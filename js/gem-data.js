/* Conexão somente de identidade visual nesta etapa.
   Dados pedagógicos só serão carregados após a migração de autenticação e
   isolamento por GEM, para não reproduzir no navegador permissões antigas. */
(function () {

  // Uma chamada por aluna/data: o maior id corresponde ao lançamento mais recente.
  function consolidarChamadas(historico = []) {
    const porDia = new Map();
    const data = v => { const t=String(v||'').trim(); const m=t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/); return m ? m[3]+'-'+m[2].padStart(2,'0')+'-'+m[1].padStart(2,'0') : t.slice(0,10); };
    const status = v => { const t=String(v||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').trim().toLowerCase(); return ({presente:'Presente',ausente:'Ausente',falta:'Ausente',justificada:'Justificada','falta justificada':'Justificada'})[t] || String(v||'').trim(); };
    for (const r of historico) if(r.Tipo==='Chamada') {
      const chave=JSON.stringify([r.Aluna||'',data(r.Data)]), anterior=porDia.get(chave);
      if(!anterior || Number(r.id||0)>=Number(anterior.id||0)) porDia.set(chave,r);
    }
    return historico.filter(r=>r.Tipo!=='Chamada' || porDia.get(JSON.stringify([r.Aluna||'',data(r.Data)]))===r)
      .map(r=>r.Tipo==='Chamada'?{...r,Data:data(r.Data).split('-').reverse().join('/'),Status:status(r.Status)}:r);
  }
  function completarFaltasAntigas(historico, alunas) {
    const iso=v=>{const s=String(v||'').trim(),m=s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);return m?m[3]+'-'+m[2].padStart(2,'0')+'-'+m[1].padStart(2,'0'):/^\d{4}-\d{2}-\d{2}/.test(s)?s.slice(0,10):'';};
    const base=consolidarChamadas(historico.filter(r=>!r.falta_inferida));
    const datas=[...new Set(base.filter(r=>r.Tipo==='Chamada'&&r.importacao_chave).map(r=>iso(r.Data)).filter(d=>d>='2025-01-01'))];
    const existentes=new Set(base.filter(r=>r.Tipo==='Chamada').map(r=>JSON.stringify([r.Aluna,iso(r.Data)])));
    const primeiro=new Map();
    for(const r of base){const tipo=String(r.Tipo||'').replace(/^Analise_/,'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();const d=iso(r.Data);if(['pratica','teoria','solfejo','solfejo melodico','canto'].includes(tipo)&&d&&(!primeiro.has(r.Aluna)||d<primeiro.get(r.Aluna)))primeiro.set(r.Aluna,d);}
    const inferidas=[];
    for(const a of alunas){const cadastro=iso(a.data_inicio),inicio=cadastro||primeiro.get(a.nome);if(!inicio)continue;
      for(const d of datas)if(d>=inicio&&!existentes.has(JSON.stringify([a.nome,d]))){
        inferidas.push({Aluna:a.nome,Data:d.split('-').reverse().join('/'),Tipo:'Chamada',Status:'Ausente',falta_inferida:true,
          Observacao:'Falta inferida da chamada antiga: nome ausente das listas de presentes e justificadas. Referência: '+(cadastro?'data de início cadastrada':'primeiro registro de aula (provisório)')+' — '+inicio.split('-').reverse().join('/')+'.'});
      }
    }
    return [...base,...inferidas];
  }
  async function frequenciaAntiga(banco) {
    const ler=async(tabela,colunas,ordem)=>{const itens=[];for(let i=0;;i+=500){const r=await banco.from(tabela).select(colunas).order(ordem).range(i,i+499);if(r.error)throw new Error('Não foi possível conferir a frequência histórica. Atualize para tentar novamente.',{cause:r.error});itens.push(...(r.data||[]));if((r.data||[]).length<500)return itens;}};
    const [historico,alunas]=await Promise.all([ler('historico_geral','id,Aluna,Data,Tipo,Status,importacao_chave','id'),ler('alunas','nome,data_inicio','nome')]);
    return completarFaltasAntigas(historico,alunas).filter(r=>r.falta_inferida);
  }
  async function lerHistoricoCompleto(banco, aluna) {
    const itens=[];
    for(let inicio=0;;inicio+=500){
      let consulta=banco.from('historico_geral').select('*').eq('Aluna',aluna).order('id',{ascending:false});
      const r=await consulta.range(inicio,inicio+499);
      if(r.error)return {data:null,error:r.error};
      itens.push(...(r.data||[]));if((r.data||[]).length<500)return {data:itens,error:null};
    }
  }
  const configLocal = window.GEM_SUPABASE;
  let client = null;
  let configPrincipal = null;
  let contextoGem = { nome: "GEM Vila Verde", slug: "vila-verde", externo: false, perfilSchema: "gem-pwa-v1" };
  let r2Habilitado = null;
  const tabelasPessoasSemId = new Set();
  // v2 invalida somente URLs antigas do R2 que eram assinadas diretamente.
  const CACHE_URL_ASSINADA = "gem-url-assinada-v3:";

  function slugSolicitado() {
    const valor = new URLSearchParams(window.location.search).get("gem");
    return String(valor || "").trim().toLowerCase().replace(/[^a-z0-9-]/g, "");
  }

  function criarCliente(configuracao, persistir = true) {
    return window.supabase.createClient(configuracao.url, configuracao.anonKey, {
      auth: { persistSession: persistir, autoRefreshToken: persistir }
    });
  }

  async function obterConfigPrincipal() {
    if (configPrincipal?.url && configPrincipal?.anonKey) return configPrincipal;
    if (configLocal?.url && configLocal?.anonKey) {
      configPrincipal = configLocal;
      return configPrincipal;
    }
    const resposta = await fetch("/api/runtime-config", { cache: "no-store" });
    if (!resposta.ok) throw new Error("A configuração principal do aplicativo não está disponível.");
    const remoto = await resposta.json();
    if (!remoto?.url || !remoto?.anonKey) throw new Error("A configuração principal do aplicativo está incompleta.");
    configPrincipal = remoto;
    return configPrincipal;
  }

  async function r2EstaHabilitado() {
    // O bucket é compartilhado pela plataforma, mas a API separa os objetos
    // por slug e só libera a pasta do GEM presente na sessão autenticada.
    if (r2Habilitado !== null) return r2Habilitado;
    try {
      const resposta = await fetch("/api/r2-status", { cache: "no-store", credentials: "same-origin" });
      r2Habilitado = Boolean(resposta.ok && (await resposta.json()).enabled);
    } catch (_) { r2Habilitado = false; }
    return r2Habilitado;
  }

  async function enviarFotoParaR2(tipo, arquivo) {
    if (!await r2EstaHabilitado()) return null;
    try {
      const resposta = await fetch("/api/r2-upload-url", {
        method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tipo, nome: arquivo.name, contentType: arquivo.type, tamanho: arquivo.size })
      });
      const dados = await resposta.json().catch(() => ({}));
      if (!resposta.ok || !dados.url || !dados.key) throw new Error(dados.error || "Não foi possível preparar o envio da foto.");
      const envio = await fetch(dados.url, { method: "PUT", headers: { "Content-Type": arquivo.type }, body: arquivo });
      if (!envio.ok) throw new Error("O R2 recusou o envio da foto.");
      return dados.key;
    } catch (erro) {
      // Com o R2 ativo não usamos o Supabase silenciosamente como reserva.
      // Isso esconderia uma regra CORS/credencial quebrada e voltaria a gerar
      // saída no Storage sem a Secretaria perceber. A pessoa recebe o erro e
      // pode corrigir a configuração antes de gravar uma foto no lugar errado.
      const detalhe = String(erro?.message || "erro desconhecido");
      throw new Error(`A foto não foi enviada ao R2 (${detalhe}). Confira as credenciais e o CORS do bucket antes de tentar novamente.`);
    }
  }

  // As fotos ficam em buckets privados. Sem esta memória, cada tela criava
  // uma URL assinada nova e o navegador baixava a mesma imagem novamente.
  // A URL continua privada e expira normalmente; apenas é reutilizada por 50
  // minutos no mesmo aparelho para reduzir a saída do Supabase.
  async function urlAssinadaEmCache(banco, bucket, caminho, segundos = 3600) {
    if (!caminho) return null;
    if (String(caminho).startsWith("r2:")) return "/api/r2-file?key="+encodeURIComponent(caminho);
    const chave = `${CACHE_URL_ASSINADA}${bucket}:${caminho}`;
    try {
      const salvo = JSON.parse(localStorage.getItem(chave) || "null");
      if (salvo?.url && Number(salvo.expiraEm) > Date.now()) return salvo.url;
    } catch (_) { /* cache local é apenas uma otimização */ }
    let url = null;
    if (String(caminho).startsWith("r2:")) {
      // A própria Vercel lê o objeto privado do R2 e o entrega no mesmo
      // domínio do GEM. Isso evita falhas de CORS e URLs assinadas expiradas
      // no elemento <img> do navegador.
      url = `/api/r2-file?key=${encodeURIComponent(caminho)}`;
    } else {
      const resposta = await banco.storage.from(bucket).createSignedUrl(caminho, segundos);
      if (resposta.error) throw new Error("Não foi possível autorizar a foto: " + (resposta.error.message || "verifique as permissões."));
      url = resposta.data?.signedUrl || null;
    }
    if (url) {
      try { localStorage.setItem(chave, JSON.stringify({ url, expiraEm: Date.now() + Math.max(60, segundos - 600) * 1000 })); } catch (_) { /* sem espaço local: usa a URL normalmente */ }
    }
    return url;
  }

  async function obterCliente() {
    if (client) return client;
    if (!window.supabase?.createClient) throw new Error("A biblioteca de conexão não foi carregada.");
    const principal = await obterConfigPrincipal();
    const slug = slugSolicitado();
    if (slug && slug !== "vila-verde") {
      const plataforma = criarCliente(principal, false);
      const { data: gem, error } = await plataforma.from("gems")
        .select("nome,slug,ativo,supabase_url,supabase_anon_key,perfil_schema")
        .eq("slug", slug).eq("ativo", true).maybeSingle();
      if (error || !gem) throw new Error("Este GEM não foi encontrado ou está inativo.");
      if (!gem.supabase_url || !gem.supabase_anon_key) throw new Error("A base deste GEM ainda não foi vinculada pela conta Master.");
      contextoGem = { nome: gem.nome, slug: gem.slug, externo: true, perfilSchema: gem.perfil_schema || "gem-pwa-v1" };
      client = criarCliente({ url: gem.supabase_url, anonKey: gem.supabase_anon_key });
    } else {
      contextoGem = { nome: "GEM Vila Verde", slug: "vila-verde", externo: false, perfilSchema: "gem-pwa-v1" };
      client = criarCliente(principal);
    }
    return client;
  }

  async function carregarIdentidade() {
    try {
      const banco = await obterCliente();
      const { data: visual, error } = await banco.from("config_visual_gem")
        .select("logo_path, updated_at").eq("id", 1).maybeSingle();
      if (error) throw error;

      const caminhoLogo = visual?.logo_path || "logo_atual";
      const logoUrl = await urlAssinadaEmCache(banco, "logo_gem", caminhoLogo);
      return { connected: true, logoUrl, gem: { ...contextoGem } };
    } catch (error) {
      console.warn("A identidade visual do GEM ainda não pôde ser carregada.", error);
      return { connected: false, message: "Não foi possível confirmar a conexão agora." };
    }
  }

  async function autenticar(login, senha) {
    const banco = await obterCliente();
    const usuario = String(login || "").trim().toLowerCase();
    if (!usuario || !senha) throw new Error("Informe usuário e senha.");

    // A validação passa primeiro pelo servidor. Assim, quando a sessão segura
    // estiver configurada, a senha não é mais enviada diretamente pelo navegador
    // às RPCs públicas legadas. O fallback existe só para instalações antigas que
    // ainda não têm SESSION_SECRET/R2 configurados.
    try {
      const resposta = await fetch("/api/r2-session", {
        method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ login: usuario, senha: String(senha), gem: contextoGem.slug })
      });
      const dados = await resposta.json().catch(() => ({}));
      r2Habilitado = Boolean(dados.enabled);
      if (resposta.ok && dados.session && ["Master", "Secretaria", "Professora", "Aluna"].includes(dados.perfil || "")) {
        return { role: dados.perfil, name: dados.nome || "", gem: contextoGem.nome, externo: Boolean(dados.externo), trocarSenha: Boolean(dados.trocarSenha), sessaoServidor: true };
      }
      // Se o servidor seguro respondeu, inclusive para uma credencial inválida,
      // não voltamos a expor a senha em uma chamada direta ao Supabase.
      if (dados.enabled || resposta.status !== 200) throw new Error(dados.error || "Usuário ou senha inválidos.");
    } catch (erro) {
      if (erro?.message && !/fetch|network/i.test(erro.message)) throw erro;
      // Instalações sem a rota/Vercel continuam funcionando até a configuração.
    }

    // As Secretarias de unidades novas são administradas pela Master na base
    // central. Depois do login, elas continuam usando exclusivamente os dados
    // pedagógicos da base do GEM selecionado.
    if (contextoGem.externo) {
      const plataforma = criarCliente(await obterConfigPrincipal(), false);
      const secretariaCentral = await plataforma.rpc("validar_acesso_secretaria_gem", { p_slug: contextoGem.slug, p_login: usuario, p_senha: senha });
      const contaCentral = secretariaCentral.data?.[0];
      if (contaCentral?.perfil === "secretaria") return { role: "Secretaria", name: contaCentral.nome || "Coordenação", gem: contextoGem.nome, externo: true };
    }

    // Contas novas (incluindo Master) usam Supabase Auth. A senha não passa
    // pelas tabelas pedagógicas e a sessão retornada é a sessão oficial. A
    // primeira administradora pode entrar por "master" ou pelo e-mail que
    // foi definido para ela na migration da plataforma.
    const emailAuth = usuario.includes("@") ? usuario
      : (!contextoGem.externo && usuario === "master" ? "jessicavitorioit@gmail.com" : "");
    if (emailAuth) {
      const sessao = await banco.auth.signInWithPassword({ email: emailAuth, password: senha });
      if (!sessao.error && sessao.data?.user) {
        if (!contextoGem.externo) {
          const { data: plataforma } = await banco.from("plataforma_usuarios")
            .select("nome, papel, ativo, status_convite")
            .eq("auth_user_id", sessao.data.user.id).maybeSingle();
          if (plataforma?.papel === "master" && plataforma.ativo && plataforma.status_convite === "ativo") {
            return { role: "Master", name: plataforma.nome, gem: null, sessao: true, externo: false };
          }
        }
      }
    }

    // A Secretaria já usa esta RPC no Streamlit. Ela devolve somente o perfil
    // correto após conferir a senha no banco.
    const secretaria = await banco.rpc("validar_acesso", { p_login: usuario, p_senha: senha });
    if (secretaria.error && [401, 403].includes(Number(secretaria.error.status))) {
      throw new Error("O GEM não conseguiu validar o acesso no Supabase. Confira a chave pública anon publicada e atualize a página.");
    }
    const contaSecretaria = secretaria.data?.[0];
    if (contaSecretaria?.perfil === "secretaria") {
      return { role: "Secretaria", name: contaSecretaria.nome || "Coordenação", gem: contextoGem.nome, externo: contextoGem.externo };
    }

    // Professoras e alunas usam a ponte criada na migration desta interface.
    const pessoas = await banco.rpc("validar_acesso_gem_pessoas", { p_login: usuario, p_senha: senha });
    if (pessoas.error) {
      throw new Error(`Não foi possível validar o acesso no Supabase: ${pessoas.error.message || "confira a chave anon e as migrations do GEM."}`);
    }
    const conta = pessoas.data?.[0];
    if (!conta) throw new Error("Usuário ou senha inválidos.");
    return {
      role: conta.perfil === "professora" ? "Professora" : "Aluna",
      name: conta.nome,
      gem: contextoGem.nome,
      externo: contextoGem.externo
    };
  }

  async function encerrarSessao() {
    try {
      const banco = await obterCliente();
      const { error } = await banco.auth.signOut();
      if (error) console.warn("Não foi possível encerrar a sessão do Supabase.");
    } finally {
      try { await fetch("/api/r2-session", { method: "DELETE", credentials: "same-origin", cache: "no-store" }); }
      finally {
        try {
          Object.keys(localStorage).filter((chave) => chave.startsWith("gem-url-assinada-")).forEach((chave) => localStorage.removeItem(chave));
          if ("caches" in window) await Promise.all((await caches.keys()).filter((chave) => chave.startsWith("gem-vila-verde-images-")).map((chave) => caches.delete(chave)));
        } catch (_) { /* Limpeza local não impede o encerramento da sessão. */ }
        r2Habilitado = null;
      }
    }
  }

  async function iniciarSessaoR2(login, senha) {
    try {
      const resposta = await fetch("/api/r2-session", {
        method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ login: String(login || "").trim().toLowerCase(), senha: String(senha || ""), gem: contextoGem.slug })
      });
      const dados = await resposta.json().catch(() => ({}));
      r2Habilitado = Boolean(dados.enabled);
      // Apesar do nome histórico da função, a rota também persiste a sessão
      // dos GEMs externos. O R2 continua restrito ao Vila Verde.
      return Boolean(resposta.ok && dados.session);
    } catch (_) { return false; }
  }

  async function restaurarSessao() {
    try {
      const resposta = await fetch("/api/r2-session", { method: "GET", credentials: "same-origin", cache: "no-store" });
      const dados = await resposta.json().catch(() => ({}));
      const perfis = ["Master", "Secretaria", "Professora", "Aluna"];
      if (!resposta.ok || !dados.session || !perfis.includes(dados.perfil)) return null;
      // Um cookie de outro GEM jamais restaura uma tela na base errada.
      if (String(dados.gem || "vila-verde") !== contextoGem.slug) return null;
      r2Habilitado = Boolean(dados.enabled);
      return { role: dados.perfil, name: dados.nome, gem: contextoGem.nome, externo: Boolean(dados.externo), trocarSenha: Boolean(dados.trocarSenha) };
    } catch (_) { return null; }
  }

  async function listarGems() {
    const banco = await obterCliente();
    const { data, error } = await banco.from("gems")
      .select("id, nome, slug, ativo, perfil_schema, supabase_url, supabase_anon_key, created_at")
      .order("nome", { ascending: true });
    if (error) throw new Error("Não foi possível carregar os GEMs.", { cause: error });
    return data || [];
  }

  async function criarGem(nome, slug, conexao = {}) {
    const banco = await obterCliente();
    const slugLimpo = String(slug || "").trim().toLowerCase()
      .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    if (!String(nome || "").trim() || !slugLimpo) throw new Error("Informe o nome e um identificador para o GEM.");
    const url = String(conexao.url || "").trim().replace(/\/$/, "");
    const anonKey = String(conexao.anonKey || "").trim();
    if (!/^https:\/\/[^\s]+\.supabase\.co$/i.test(url) || !anonKey) throw new Error("Informe a URL e a chave anon da base Supabase exclusiva deste GEM.");
    const { error } = await banco.from("gems").insert({ nome: String(nome).trim(), slug: slugLimpo, supabase_url: url, supabase_anon_key: anonKey, perfil_schema: "gem-pwa-v1" });
    if (error) throw new Error(error.code === "23505" ? "Já existe um GEM com esse identificador." : "Não foi possível criar o GEM.");
  }

  async function alterarStatusGem(id, ativo) {
    if (!id) throw new Error("GEM inválido.");
    const banco = await obterCliente();
    const { error } = await banco.from("gems").update({ ativo: Boolean(ativo), updated_at: new Date().toISOString() }).eq("id", id);
    if (error) throw new Error("Não foi possível alterar o status do GEM.", { cause: error });
  }

  async function removerGem(id, slug) {
    if (!id || String(slug) === "vila-verde") throw new Error("A unidade principal não pode ser excluída por esta tela.");
    const banco = await obterCliente();
    const { error } = await banco.from("gems").delete().eq("id", id);
    if (error) throw new Error("Não foi possível excluir o cadastro do GEM.", { cause: error });
  }

  async function gemAtivo() {
    await obterCliente();
    return { ...contextoGem };
  }

  async function dadosPlataformaMaster() {
    const banco = await obterCliente();
    const [gems, usuarios, acessos] = await Promise.all([
      banco.from("gems").select("*").order("nome"),
      banco.from("plataforma_usuarios").select("*").order("created_at"),
      banco.from("gem_acessos").select("gem_id,papel,ativo")
    ]);
    const falha = [gems, usuarios, acessos].find((resultado) => resultado.error)?.error;
    if (falha) throw new Error("Não foi possível carregar a administração da plataforma.", { cause: falha });
    return { gems: gems.data || [], usuarios: usuarios.data || [], acessos: acessos.data || [] };
  }

  async function dadosSecretariasGems() {
    // A sessão Master é HttpOnly e não precisa (nem deve) virar uma sessão
    // Supabase no navegador. Por isso a relação é lida pelo servidor, que
    // valida o papel Master antes de consultar a base principal.
    if (!contextoGem.externo) {
      const resposta = await fetch("/api/contas-acesso", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ acao: "listar-secretarias-gems" }) });
      const retorno = await resposta.json().catch(() => ({}));
      if (!resposta.ok || !retorno.ok) throw new Error(retorno.error || "Não foi possível carregar as Secretarias dos GEMs.");
      return { gems: retorno.gems || [], secretarias: retorno.secretarias || [] };
    }
    const banco = await obterCliente();
    const [gems, secretarias] = await Promise.all([
      banco.from("gems").select("id,nome,slug,ativo").order("nome"),
      banco.from("gem_secretarias").select("id,gem_id,nome,login,ativo,created_at").order("nome")
    ]);
    const falha = [gems, secretarias].find((resultado) => resultado.error)?.error;
    if (falha) throw new Error("Não foi possível carregar as Secretarias dos GEMs. Execute a migration 011 na base principal.", { cause: falha });
    return { gems: gems.data || [], secretarias: secretarias.data || [] };
  }

  async function salvarSecretariaGem({ id = null, gemId, nome, login, senha = "", ativo = true }) {
    if (!gemId || !String(nome || "").trim() || !String(login || "").trim()) throw new Error("Escolha o GEM e informe nome e usuário da Secretaria.");
    if (!id && String(senha || "").length < 6) throw new Error("Informe uma senha inicial com pelo menos 6 caracteres.");
    if (id && senha && String(senha).length < 6) throw new Error("A nova senha deve ter pelo menos 6 caracteres.");
    if (!contextoGem.externo && r2Habilitado) {
      const resposta = await fetch("/api/contas-acesso", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ acao: "salvar-secretaria-gem", id, gemId, nome: String(nome).trim(), login: String(login).trim().toLowerCase(), senha: String(senha || ""), ativo: Boolean(ativo) }) });
      const retorno = await resposta.json().catch(() => ({}));
      if (!resposta.ok || !retorno.ok) throw new Error(retorno.error || "Não foi possível salvar a Secretaria.");
      return;
    }
    const banco = await obterCliente();
    const { error } = await banco.rpc("salvar_secretaria_gem", { p_id: id, p_gem_id: gemId, p_nome: String(nome).trim(), p_login: String(login).trim().toLowerCase(), p_senha: String(senha || ""), p_ativo: Boolean(ativo) });
    if (error) throw new Error(error.message || "Não foi possível salvar a Secretaria.");
  }

  async function dadosSecretariaVilaVerde() {
    const resposta = await fetch("/api/contas-acesso", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ acao: "listar-secretaria-vila-verde" }) });
    const retorno = await resposta.json().catch(() => ({}));
    if (!resposta.ok || !retorno.ok) throw new Error(retorno.error || "Não foi possível carregar a conta da Secretaria do Vila Verde.");
    return retorno.secretaria;
  }

  async function salvarSecretariaVilaVerde({ id, nome, login, senha = "", ativo = true }) {
    const resposta = await fetch("/api/contas-acesso", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ acao: "salvar-secretaria-vila-verde", id, nome: String(nome || "").trim(), login: String(login || "").trim().toLowerCase(), senha: String(senha || ""), ativo: Boolean(ativo) }) });
    const retorno = await resposta.json().catch(() => ({}));
    if (!resposta.ok || !retorno.ok) throw new Error(retorno.error || "Não foi possível salvar a Secretaria.");
  }

  function normalizar(texto) {
    return String(texto || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toUpperCase();
  }

  async function enviarLogoGem(arquivo) {
    if (!arquivo) throw new Error("Escolha a imagem da logo.");
    const banco = await obterCliente();
    const extensao = (arquivo.name.split(".").pop() || "png").toLowerCase();
    let caminho = await enviarFotoParaR2("logo", arquivo);
    // No Vila Verde, imagens novas sempre pertencem ao R2. Não podemos
    // voltar ao Storage do Supabase sem avisar, pois isso voltaria a gerar
    // saída e deixaria a falha de configuração invisível. Os GEMs externos
    // continuam isolados no Storage da própria unidade.
    if (!caminho && !contextoGem.externo) throw new Error("O R2 não está configurado para receber a logo.");
    if (!caminho) {
      caminho = `logo_atual.${extensao}`;
      const envio = await banco.storage.from("logo_gem").upload(caminho, arquivo, { upsert: true, contentType: arquivo.type || "image/png" });
      if (envio.error) throw new Error("Não foi possível enviar a logo.", { cause: envio.error });
    }
    try { localStorage.removeItem(`${CACHE_URL_ASSINADA}logo_gem:${caminho}`); } catch (_) { /* sem cache local */ }
    const salvar = await banco.from("config_visual_gem").upsert({ id: 1, logo_path: caminho, updated_at: new Date().toISOString() });
    if (salvar.error) throw new Error("A logo foi enviada, mas não foi possível registrar a configuração.", { cause: salvar.error });
    return carregarIdentidade();
  }

  async function perfilSecretaria() {
    const banco = await obterCliente();
    const { data, error } = await banco.from("secretaria_perfil").select("nome_exibicao,foto_path").eq("id", 1).maybeSingle();
    if (error && error.code !== "42P01") throw new Error("Não foi possível carregar o perfil da Coordenação.");
    if (!data?.foto_path) return data || {};
    return { ...data, fotoUrl: await urlAssinadaEmCache(banco, "fotos_secretaria_gem", data.foto_path) };
  }

  async function perfilProfessora(nome) {
    const banco = await obterCliente();
    const { data, error } = await banco.from("professoras").select("*").eq("nome", nome).maybeSingle();
    if (error) throw new Error("Não foi possível carregar o perfil da professora.", { cause: error });
    if (!data?.foto_path) return data || {};
    return { ...data, fotoUrl: await urlAssinadaEmCache(banco, "fotos_professoras", data.foto_path) };
  }

  async function perfilAluna(nome) {
    const banco = await obterCliente();
    const { data, error } = await banco.from("alunas").select("nome,foto_path").eq("nome", nome).maybeSingle();
    if (error) throw new Error("Não foi possível carregar a foto da aluna.", { cause: error });
    if (!data?.foto_path) return data || {};
    return { ...data, fotoUrl: await urlAssinadaEmCache(banco, "fotos_alunas", data.foto_path) };
  }

  async function dadosMetodos() {
    const banco = await obterCliente();
    const { data, error } = await banco.from("config_metodos").select("*").order("categoria").order("nome");
    if (error) throw new Error(error.code === "42P01" ? "A biblioteca de métodos ainda não foi criada no banco." : "Não foi possível carregar a biblioteca de métodos.");
    return data || [];
  }

  async function criarMetodo(nome, categoria) {
    const banco = await obterCliente();
    const registro = { nome: String(nome || "").trim(), categoria: String(categoria || "").trim() };
    if (!registro.nome || !registro.categoria) throw new Error("Informe o nome e a área do método.");
    const { error } = await banco.from("config_metodos").insert(registro);
    if (error) throw new Error("Não foi possível salvar o método.", { cause: error });
  }

  async function removerMetodo(metodo) {
    const banco = await obterCliente();
    let consulta = banco.from("config_metodos").delete();
    consulta = metodo.id != null ? consulta.eq("id", metodo.id) : consulta.eq("nome", metodo.nome).eq("categoria", metodo.categoria);
    const { error } = await consulta;
    if (error) throw new Error("Não foi possível remover o método.", { cause: error });
  }

  async function salvarPerfilSecretaria({ nome, arquivo }) {
    const banco = await obterCliente();
    let foto_path;
    if (arquivo) {
      const extensao = (arquivo.name.split(".").pop() || "png").toLowerCase();
      foto_path = await enviarFotoParaR2("secretaria", arquivo);
      if (!foto_path && !contextoGem.externo) throw new Error("O R2 não está configurado para receber a foto da Coordenação.");
      if (!foto_path) {
        foto_path = `coordenacao.${extensao}`;
        const envio = await banco.storage.from("fotos_secretaria_gem").upload(foto_path, arquivo, { upsert: true, contentType: arquivo.type || "image/png" });
        if (envio.error) throw new Error("Não foi possível enviar a foto da Coordenação.", { cause: envio.error });
      }
      try { localStorage.removeItem(`${CACHE_URL_ASSINADA}fotos_secretaria_gem:${foto_path}`); } catch (_) { /* sem cache local */ }
    }
    const dados = { id: 1, nome_exibicao: String(nome || "Coordenação").trim(), updated_at: new Date().toISOString() };
    if (foto_path) dados.foto_path = foto_path;
    const { error } = await banco.from("secretaria_perfil").upsert(dados);
    if (error) throw new Error("Execute a migration 004_perfil_secretaria_e_marca.sql no Supabase antes de salvar este perfil.", { cause: error });
    return perfilSecretaria();
  }

  async function dadosVisaoGeral(dataIso, { incluirHistoricoAusentes = false, excluirDesativadas = false } = {}) {
    const banco = await obterCliente(); const data = dataBr(dataIso);
    const [calendario, historico, estudos] = await Promise.all([
      banco.from("calendario").select("escala").eq("id", data).maybeSingle(),
      banco.from("historico_geral").select("*").eq("Data", data).order("id", { ascending: true }),
      consultarEstudos({datas:[data]}).then(data=>({data}))
    ]);
    if (calendario.error || historico.error) throw new Error("Não foi possível carregar a visão geral desta data.");
    const desativadas = new Set();
    if (excluirDesativadas) {
      for (let inicio = 0; ; inicio += 500) {
        const resultado = await banco.from('alunas').select('nome').eq('ativo', false).order('nome').range(inicio, inicio + 499);
        if (resultado.error) throw new Error('Não foi possível conferir as alunas desativadas para gerar o relatório. Tente novamente.');
        (resultado.data || []).forEach(item => desativadas.add(normalizar(item.nome)));
        if ((resultado.data || []).length < 500) break;
      }
    }
    const incluir = nome => !desativadas.has(normalizar(nome));
    const escala = (calendario.data?.escala || []).filter(item => incluir(item.Aluna));
    const chamadaAntiga = (historico.data || []).some(r=>r.Tipo==='Chamada'&&r.importacao_chave);
    const inferidas = chamadaAntiga ? (await frequenciaAntiga(banco)).filter(r=>r.Data===data) : [];
    const registros = consolidarChamadas([...(historico.data || []),...inferidas]).filter(item => incluir(item.Aluna));
    const alunas = [...new Set([...escala.map((linha) => linha.Aluna),...(chamadaAntiga ? registros.filter(r=>r.Tipo==='Chamada').map(r=>r.Aluna) : [])].filter(Boolean))];
    const chamadas = registros.filter((item) => item.Tipo === "Chamada");
    const ausentes = chamadas.filter((item) => ["Ausente", "Justificada"].includes(item.Status));
    const analises = registros.filter((item) => String(item.Tipo || "").startsWith("Analise_"));
    const historicoComplementar = [];
    if (incluirHistoricoAusentes) {
      const ultimaChamada = new Map(chamadas.map(item => [item.Aluna, item]));
      const nomes = [...ultimaChamada.values()].filter(item => ['Ausente', 'Justificada'].includes(item.Status)).map(item => item.Aluna).filter(Boolean);
      // Não carregar todo o GEM nem truncar históricos no limite do Supabase.
      for (let grupo = 0; grupo < nomes.length; grupo += 20) {
        for (let inicio = 0; ; inicio += 500) {
          const resultado = await banco.from('historico_geral')
            .select('id,Data,Aluna,Tipo,Status,Observacao,Licao_Atual,Licao_Casa,Dificuldades,Instrutora')
            .in('Aluna', nomes.slice(grupo, grupo + 20)).order('id', { ascending: true }).range(inicio, inicio + 499);
          if (resultado.error) throw new Error('Não foi possível carregar as aulas anteriores e lições pendentes das alunas ausentes. Tente novamente.');
          historicoComplementar.push(...(resultado.data || []));
          if ((resultado.data || []).length < 500) break;
        }
      }
    }
    return { data, escala, alunas, ausentes, analises, registros, historicoComplementar, estudos: estudos.error ? [] : (estudos.data || []).filter(item => incluir(item.aluna)) };
  }

  async function dadosPessoas() {
    // Primeira tela migrada: no Vila Verde com sessão segura, nomes, turmas e
    // perfis chegam pelo servidor. As demais bases mantêm a ponte temporária.
    if (!contextoGem.externo && r2Habilitado) {
      const resposta = await fetch("/api/contas-acesso", { method: "POST", credentials: "same-origin", cache: "no-store", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ acao: "listar-pessoas" }) });
      const retorno = await resposta.json().catch(() => ({}));
      if (resposta.ok) return { alunas: retorno.alunas || [], professoras: retorno.professoras || [], secretarias: retorno.secretarias || [] };
      if (resposta.status !== 409) throw new Error(retorno.error || "Não foi possível carregar turmas e pessoas.");
    }
    const banco = await obterCliente();
    const plataforma = contextoGem.externo ? criarCliente(await obterConfigPrincipal(), false) : null;
    const consultar = async (tabela, campos, ordem) => {
      const buscar = (semId) => {
        let consulta = banco.from(tabela).select(semId ? campos : `id,${campos}`);
        ordem.forEach((campo) => { consulta = consulta.order(campo); });
        return consulta;
      };
      let resultado = await buscar(tabelasPessoasSemId.has(tabela));
      // A base original identifica pessoas pelo nome; GEMs novos têm UUID.
      // Mantém os dois formatos e não consulta senhas para montar a lista.
      if (["42703", "PGRST204"].includes(resultado.error?.code) && /\bid\b/i.test(resultado.error.message || "")) {
        tabelasPessoasSemId.add(tabela);
        resultado = await buscar(true);
      }
      return resultado;
    };
    const [alunas, professoras, secretarias, secretariasCentralizadas] = await Promise.all([
      (async () => {
        const resultado = await consultar("alunas", "nome,turma,login,ativo,foto_path,comum,data_inicio", ["turma", "nome"]);
        if (["42703", "PGRST204"].includes(resultado.error?.code) && /comum|data_inicio/i.test(resultado.error.message || '')) return consultar("alunas", "nome,turma,login,ativo,foto_path", ["turma", "nome"]);
        return resultado;
      })(),
      consultar("professoras", "nome,login,ativo,foto_path", ["nome"]),
      consultar("secretarias", "nome,ativo", ["nome"]),
      plataforma ? plataforma.rpc("listar_secretarias_gem_publicas", { p_slug: contextoGem.slug }) : Promise.resolve({ data: [] })
    ]);
    if (alunas.error || professoras.error) {
      const erro = alunas.error || professoras.error;
      throw new Error(`Não foi possível carregar turmas e pessoas: ${erro.message || "verifique as permissões do Supabase."}`);
    }
    const nomesLocais = new Set((secretarias.data || []).map((item) => normalizar(item.nome)));
    const centralizadas = (secretariasCentralizadas.data || []).filter((item) => !nomesLocais.has(normalizar(item.nome))).map((item) => ({ id: `central-${item.login}`, nome: item.nome, login: item.login, ativo: true, origem_master: true }));
    return { alunas: alunas.data || [], professoras: professoras.data || [], secretarias: [...(secretarias.data || []), ...centralizadas] };
  }

  async function fotosPessoas() {
    const banco = await obterCliente();
    const [alunas, professoras] = await Promise.all([
      banco.from("alunas").select("nome, foto_path").not("foto_path", "is", null),
      banco.from("professoras").select("nome, foto_path").not("foto_path", "is", null)
    ]);
    const erros = [];
    if(alunas.error || professoras.error) erros.push("Não foi possível consultar as fotos: "+((alunas.error || professoras.error).message || "verifique as permissões."));
    const carregar = async (registros, bucket) => {
      const resultado = {};
      await Promise.all((registros || []).map(async (pessoa) => {
        try {
          const url = await urlAssinadaEmCache(banco, bucket, pessoa.foto_path);
          if (url) resultado[pessoa.nome] = url;
        } catch (erro) { erros.push(pessoa.nome+": "+erro.message); }
      }));
      return resultado;
    };
    return {
      aluna: alunas.error ? {} : await carregar(alunas.data, "fotos_alunas"),
      professora: professoras.error ? {} : await carregar(professoras.data, "fotos_professoras"), erros
    };
  }

  async function dadosCoordenacoesProfessoras() {
    const banco = await obterCliente();
    const { data, error } = await banco.from("coordenacoes_professoras").select("*").order("inicio", { ascending: false });
    if (error) {
      if (["42P01", "PGRST205"].includes(error.code)) throw new Error("A tabela da professora coordenadora ainda não existe no Supabase. Execute a migration 009 e atualize a página.");
      throw new Error(`Não foi possível carregar as coordenações (${error.code || "erro"}): ${error.message || "verifique as permissões da tabela."}`);
    }
    return data || [];
  }

  async function definirCoordenadoraProfessora({ professora, inicio, fim, periodo }) {
    if (!String(professora || "").trim() || !inicio || !fim) throw new Error("Escolha a professora e informe o início e o fim da coordenação.");
    if (fim < inicio) throw new Error("A data final não pode ser anterior à data inicial.");
    const banco = await obterCliente();
    const existentes = await dadosCoordenacoesProfessoras();
    // Coordenações simultâneas são independentes; adicionar não encerra as demais.
    const duplicada = existentes.some(item => normalizar(item.professora) === normalizar(professora) && item.inicio <= fim && item.fim >= inicio);
    if (duplicada) throw new Error("Esta professora já possui uma coordenação neste período. Confira as datas ou escolha outra professora.");
    const { data, error } = await banco.from("coordenacoes_professoras").insert({ professora: String(professora).trim(), inicio, fim, periodo: String(periodo || "Coordenação").trim() || "Coordenação" }).select("*");
    if (error) throw new Error("Não foi possível definir a professora coordenadora.", { cause: error });
    if (!data?.length) throw new Error("O banco não confirmou a nova coordenadora. Recarregue a lista antes de tentar novamente.");
    return data[0];
  }

  async function professoraEhCoordenadora(nome, dataIso = new Date().toISOString().slice(0, 10)) {
    try {
      const coordenacoes = await dadosCoordenacoesProfessoras();
      const nomeNormalizado = normalizar(nome);
      return coordenacoes.some((item) => normalizar(item.professora) === nomeNormalizado && item.inicio <= dataIso && item.fim >= dataIso);
    } catch (error) {
      // A migration não impede o login de professoras que já usam o GEM.
      if (/migration 009/i.test(error.message || "")) return false;
      throw error;
    }
  }

  async function salvarPessoa(tipo, dados, id, nomeAtual = "") {
    if (tipo === 'aluna') {
      dados = {...dados};
      if ('comum' in dados) dados.comum = String(dados.comum || '').trim() || null;
      if ('data_inicio' in dados) {
        dados.data_inicio = String(dados.data_inicio || '').trim() || null;
        if (dados.data_inicio) {
          const data = new Date(dados.data_inicio + 'T12:00:00Z');
          if (!/^\d{4}-\d{2}-\d{2}$/.test(dados.data_inicio) || !Number.isFinite(data.getTime()) || data.toISOString().slice(0,10) !== dados.data_inicio) throw new Error('Informe uma data de início válida ou deixe o campo vazio.');
        }
      }
    }
    // No Vila Verde, novos cadastros e alterações de alunas/professoras passam
    // pela rota protegida. Ela grava o cadastro normal e a conta com hash no
    // mesmo fluxo, sem colocar a senha em texto na tabela da pessoa.
    if (["aluna", "professora"].includes(tipo) && !contextoGem.externo && r2Habilitado && dados.nome && dados.login) {
      const resposta = await fetch("/api/contas-acesso", {
        method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tipo, dados, id: id || null, nomeAtual })
      });
      const retorno = await resposta.json().catch(() => ({}));
      if (resposta.ok && retorno.ok) return;
      throw new Error(retorno.error || "Não foi possível salvar o cadastro com segurança.");
    }
    const banco = await obterCliente(); const tabela = ({ aluna: "alunas", professora: "professoras", secretaria: "secretarias" })[tipo];
    if (!tabela) throw new Error("Tipo de pessoa inválido.");
    const consulta = nomeAtual ? banco.from(tabela).update(dados).eq("nome", nomeAtual) : id ? banco.from(tabela).update(dados).eq("id", id) : banco.from(tabela).insert(dados);
    const { error } = await consulta;
    if (error && tipo === 'aluna' && ['42703','PGRST204'].includes(error.code) && /comum|data_inicio/i.test(error.message || '')) throw new Error('Não foi possível salvar. Execute a migration 014_alunas_comum_data_inicio.sql no Supabase deste GEM para habilitar Comum e Data de início.');
    if (error) throw new Error(error.message || "Não foi possível salvar.");
  }

  async function alterarMinhaSenha({ senhaAtual, senhaNova, confirmarSenha }) {
    const resposta = await fetch("/api/contas-acesso", {
      method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ acao: "alterar-minha-senha", senhaAtual: String(senhaAtual || ""), senhaNova: String(senhaNova || ""), confirmarSenha: String(confirmarSenha || "") })
    });
    const retorno = await resposta.json().catch(() => ({}));
    if (!resposta.ok || !retorno.ok) throw new Error(retorno.error || "Não foi possível alterar a senha.");
  }

  async function alterarStatusPessoa(tipo, nome, ativo) {
    const resposta = await fetch("/api/contas-acesso", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ acao: "alterar-status", tipo, nomeAtual: nome, ativo: Boolean(ativo) }) });
    const retorno = await resposta.json().catch(() => ({}));
    if (!resposta.ok || !retorno.ok) throw new Error(retorno.error || "Não foi possível alterar o acesso.");
  }

  async function excluirUsuarioAcesso(tipo, nome) {
    const resposta = await fetch("/api/contas-acesso", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ acao: "excluir-usuario", tipo, nomeAtual: nome }) });
    const retorno = await resposta.json().catch(() => ({}));
    if (!resposta.ok || !retorno.ok) throw new Error(retorno.error || "Não foi possível excluir o usuário de acesso.");
  }

  async function enviarFotoPessoa(tipo, arquivo) {
    if (!arquivo) return null;
    if (!['aluna', 'professora'].includes(tipo)) throw new Error("Foto disponível somente para aluna ou professora.");
    const extensao = String(arquivo.name || "").split(".").pop().toLowerCase();
    if (!['jpg', 'jpeg', 'png', 'webp'].includes(extensao)) throw new Error("Envie uma foto JPG, PNG ou WEBP.");
    // Fotos de celular muito grandes multiplicam a saída do Storage. O limite
    // evita cadastrar uma foto desproporcional para o avatar do sistema.
    if (arquivo.size > 5 * 1024 * 1024) throw new Error("A foto deve ter no máximo 5 MB.");
    const caminhoR2 = await enviarFotoParaR2(tipo, arquivo);
    if (caminhoR2) return caminhoR2;
    if (!contextoGem.externo) throw new Error("O R2 não está configurado para receber fotos. Verifique as chaves do R2 na Vercel.");
    // Cada GEM externo tem sua própria base e seu próprio Storage. Essa é a
    // única situação em que mantemos o envio para o Supabase.
    const banco = await obterCliente();
    const bucket = tipo === 'aluna' ? 'fotos_alunas' : 'fotos_professoras';
    const caminho = `${crypto.randomUUID()}_${String(arquivo.name).normalize('NFD').replace(/[\\u0300-\\u036f]/g, '').replace(/[^a-zA-Z0-9._-]+/g, '_')}`;
    const { error } = await banco.storage.from(bucket).upload(caminho, arquivo, { contentType: arquivo.type || `image/${extensao === 'jpg' ? 'jpeg' : extensao}` });
    if (error) throw new Error(error.message?.toLowerCase().includes("bucket") ? "O armazenamento de fotos ainda não está configurado. Execute a migration 007 no Supabase." : "Não foi possível enviar a foto.");
    return caminho;
  }

  async function atualizarMinhaFotoProfessora(nome, arquivo) {
    throw new Error("Somente a Secretaria pode alterar fotos de perfil.");
  }

  async function dadosDocumentos() {
    const banco = await obterCliente();
    const { data, error } = await banco.from("gabaritos").select("*").order("id", { ascending: false });
    if (error) throw new Error(`Não foi possível carregar documentos: ${error.message || "verifique as permissões."}`, { cause: error });
    return data || [];
  }

  async function enviarDocumento({ arquivo, titulo, disciplina, data, turma, aluna, observacao, visivel, professora = "Secretaria" }) {
    if (!arquivo || !titulo) throw new Error("Informe o título e selecione o arquivo.");
    const banco = await obterCliente(); const caminho = `${crypto.randomUUID()}_${arquivo.name.replace(/[^a-zA-Z0-9._-]+/g, "_")}`;
    const envio = await banco.storage.from("gabaritos").upload(caminho, arquivo, { contentType: arquivo.type || "application/octet-stream" });
    if (envio.error) throw new Error("Não foi possível enviar o arquivo.", { cause: envio.error });
    const { error } = await banco.from("gabaritos").insert({ titulo, disciplina, turma: turma || null, aluna: aluna || null, observacao: observacao || "", professora, arquivo_path: caminho, arquivo_nome: arquivo.name, data_correcao: data || new Date().toISOString().slice(0, 10), visivel_alunas: Boolean(visivel) });
    if (error) throw new Error("O arquivo foi enviado, mas o documento não foi registrado.", { cause: error });
  }

  async function removerDocumento(documento) {
    if (!documento?.id || !documento?.arquivo_path) throw new Error("Documento inválido para exclusão.");
    const banco = await obterCliente();
    const { error: apagarCadastro } = await banco.from("gabaritos").delete().eq("id", documento.id);
    if (apagarCadastro) throw new Error("Não foi possível excluir o cadastro do documento.", { cause: apagarCadastro });
    // O cadastro é apagado primeiro para que o arquivo não siga aparecendo no
    // aplicativo mesmo se o Storage estiver temporariamente indisponível.
    const { error: apagarArquivo } = await banco.storage.from("gabaritos").remove([documento.arquivo_path]);
    if (apagarArquivo) console.warn("Cadastro excluído, mas o arquivo não pôde ser removido do Storage.", apagarArquivo);
  }

  async function urlDocumento(caminho) {
    const banco = await obterCliente(); const { data, error } = await banco.storage.from("gabaritos").createSignedUrl(caminho, 3600);
    if (error) throw new Error("Não foi possível abrir este documento.", { cause: error }); return data?.signedUrl;
  }

  async function dadosProvas() {
    const banco = await obterCliente(); const [avaliacoes, notas, responsaveis] = await Promise.all([banco.from("avaliacoes").select("*").order("data_avaliacao", { ascending: false }), banco.from("avaliacao_notas").select("*"), banco.from("avaliacao_responsaveis").select("*")]);
    if (avaliacoes.error || notas.error || responsaveis.error) throw new Error(`Não foi possível carregar provas: ${(avaliacoes.error || notas.error || responsaveis.error).message || "verifique as permissões e a tabela de responsáveis."}`);
    return { avaliacoes: avaliacoes.data || [], notas: notas.data || [], responsaveis: responsaveis.data || [] };
  }

  async function criarProva(titulo, data) {
    const banco = await obterCliente(); const { data: criada, error } = await banco.from("avaliacoes").insert({ titulo, data_avaliacao: data }).select().single(); if (error) throw new Error("Não foi possível criar a avaliação.", { cause: error }); return criada;
  }

  async function salvarResponsaveisAvaliacao(avaliacaoId, responsaveis) {
    const linhas = (responsaveis || []).filter((item) => item.aluna && item.disciplina && item.professora).map((item) => ({ avaliacao_id: avaliacaoId, aluna: item.aluna, disciplina: item.disciplina, professora: item.professora, professora_2: item.professora_2 || null }));
    if (!linhas.length) throw new Error("Escolha ao menos uma professora responsável.");
    if (linhas.some((item) => item.professora_2 === item.professora)) throw new Error("A segunda professora deve ser diferente da primeira.");
    const banco = await obterCliente(); const { error } = await banco.from("avaliacao_responsaveis").upsert(linhas, { onConflict: "avaliacao_id,aluna,disciplina" });
    if (error) {
      const codigo = String(error.code || "");
      if (["42703", "PGRST204", "42P10"].includes(codigo) || /professora_2|on conflict/i.test(String(error.message || ""))) {
        throw new Error("Não foi possível salvar as professoras responsáveis porque este banco ainda não tem a estrutura do novo boletim. Execute a migration 017_boletins_liberacao_duas_professoras.sql no Supabase deste GEM e tente novamente.", { cause: error });
      }
      throw new Error("Não foi possível salvar as professoras responsáveis. Confira se você tem permissão para alterar avaliações e tente novamente.", { cause: error });
    }
  }

  async function removerProva(avaliacaoId) {
    const banco = await obterCliente(); const { error } = await banco.from("avaliacoes").delete().eq("id", avaliacaoId);
    if (error) throw new Error("Não foi possível excluir a avaliação.", { cause: error });
  }

  async function salvarNotaAvaliacao({ avaliacaoId, aluna, disciplina, nota, observacao = "", professora = null }) {
    const banco = await obterCliente();
    const registro = { avaliacao_id: avaliacaoId, aluna, disciplina, nota: Number(nota), observacao: String(observacao || "").trim() || null };
    if (professora) registro.professora = professora;
    if (!registro.aluna || !registro.disciplina || !Number.isFinite(registro.nota)) throw new Error("Informe aluna, disciplina e nota.");
    if (professora) {
      const { data: avaliacao, error: erroAvaliacao } = await banco.from("avaliacoes").select("boletim_liberado").eq("id", avaliacaoId).maybeSingle();
      if (erroAvaliacao) throw new Error("Não foi possível conferir se o boletim já foi liberado.", { cause: erroAvaliacao });
      if (avaliacao?.boletim_liberado) throw new Error("Este boletim já foi liberado para as alunas. As notas não podem mais ser alteradas por professoras; peça à Secretaria para fazer qualquer correção.");
    }
    let consulta = banco.from("avaliacao_notas").select("id").eq("avaliacao_id", avaliacaoId).eq("aluna", aluna).eq("disciplina", disciplina);
    if (professora) consulta = consulta.eq("professora", professora);
    else consulta = consulta.is("professora", null);
    const existente = await consulta.maybeSingle();
    const { error } = existente.data?.id ? await banco.from("avaliacao_notas").update(registro).eq("id", existente.data.id) : await banco.from("avaliacao_notas").insert(registro);
    if (error) throw new Error("Não foi possível salvar a nota.", { cause: error });
  }

  async function removerNotaAvaliacao(notaId) {
    if (!notaId) throw new Error("A nota selecionada não foi encontrada.");
    const banco = await obterCliente();
    const { error } = await banco.from("avaliacao_notas").delete().eq("id", notaId);
    if (error) throw new Error("Não foi possível remover esta nota.", { cause: error });
  }

  async function proximasAvaliacoes() {
    const banco = await obterCliente();
    const hoje = new Date().toISOString().slice(0, 10);
    const { data, error } = await banco.from("avaliacoes").select("id,titulo,data_avaliacao").gte("data_avaliacao", hoje).order("data_avaliacao", { ascending: true });
    if (error) throw new Error("Não foi possível carregar as próximas avaliações.", { cause: error });
    return data || [];
  }

  async function liberarBoletimAvaliacao({ avaliacaoId, liberado, secretaria }) {
    if (!avaliacaoId) throw new Error("Selecione a avaliação para liberar.");
    const banco = await obterCliente();
    const registro = liberado
      ? { boletim_liberado: true, boletim_liberado_em: new Date().toISOString(), boletim_liberado_por: secretaria || "Secretaria" }
      : { boletim_liberado: false, boletim_liberado_em: null, boletim_liberado_por: null };
    const { error } = await banco.from("avaliacoes").update(registro).eq("id", avaliacaoId);
    if (error) throw new Error("Não foi possível alterar a liberação do boletim. Execute a migration 017_boletins_liberacao_duas_professoras.sql no Supabase.", { cause: error });
  }

  async function dadosMensagens() {
    const banco = await obterCliente();
    const { data, error } = await banco.from("mensagens").select("*").order("id", { ascending: true });
    if (error) throw new Error(error.code === "42P01" ? "A tabela de mensagens ainda não está criada ou liberada no Supabase." : "Não foi possível carregar as mensagens.");
    return data || [];
  }

  async function enviarMensagem(de, para, texto) {
    const banco = await obterCliente();
    const mensagem = String(texto || "").trim();
    if (!mensagem) throw new Error("Escreva uma mensagem antes de enviar.");
    const { error } = await banco.from("mensagens").insert({ de, para, texto: mensagem });
    if (error) throw new Error("Não foi possível enviar a mensagem.", { cause: error });
  }

  async function dadosBuscaAtiva({ inicio, fim }) {
    const dias = window.BuscaAtiva.diasPeriodo(inicio, fim);
    const banco = await obterCliente();
    const ler = async (criarConsulta) => {
      const itens = [];
      for (let pagina = 0; ; pagina += 500) {
        const { data, error } = await criarConsulta().range(pagina, pagina + 499);
        if (error) throw new Error("Não foi possível carregar a busca ativa. Verifique a conexão e tente novamente.", { cause: error });
        itens.push(...(data || []));
        if (!data || data.length < 500) return itens;
      }
    };
    const alunas = await ler(() => banco.from("alunas").select("nome,turma,ativo").order("nome"));
    const historico = [], estudos = [], calendarios = [];
    // Datas antigas são texto em DD/MM/AAAA. Não aplicar comparação
    // alfabética nelas nem truncar um período longo no limite do Supabase.
    for (let inicioLote = 0; inicioLote < dias.length; inicioLote += 30) {
      const datas = dias.slice(inicioLote, inicioLote + 30).flatMap((iso) => [iso, dataBr(iso)]);
      const lote = await Promise.all([
        ler(() => banco.from("historico_geral").select("id,Aluna,Data,Tipo,Status,Dificuldades").in("Data", datas).order("id")),
        consultarEstudos({datas:datas.filter(d=>d.includes('/'))}),
        ler(() => banco.from("calendario").select("id,escala").in("id", datas).order("id"))
      ]);
      historico.push(...lote[0]); estudos.push(...lote[1]); calendarios.push(...lote[2]);
    }
    const inferidas=(await frequenciaAntiga(banco)).filter(r=>dias.includes(r.Data.split('/').reverse().join('-')));
    return { alunas, historico: consolidarChamadas([...historico,...inferidas]), estudos, calendarios };
  }

  async function dadosResumoProfessora(dataIso) {
    const banco = await obterCliente();
    const referencia = new Date(`${dataIso}T12:00:00`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dataIso) || !Number.isFinite(referencia.getTime())) throw new Error("Selecione uma data válida.");
    const datas = [];
    for (let dia = 0; dia < 30; dia++) {
      const data = new Date(referencia); data.setDate(data.getDate() - dia);
      const iso = `${data.getFullYear()}-${String(data.getMonth() + 1).padStart(2, "0")}-${String(data.getDate()).padStart(2, "0")}`;
      datas.push(iso, dataBr(iso));
    }
    // Busca somente os campos do resumo, sem fotos, contas ou avaliações.
    // Paginação evita truncar o ranking em GEMs com mais registros.
    const lerPaginas = async (consulta) => {
      const itens = [];
      for (let inicio = 0; ; inicio += 1000) {
        const { data, error } = await consulta().range(inicio, inicio + 999);
        if (error) throw new Error("Não foi possível carregar os destaques do GEM. Tente atualizar novamente.", { cause: error });
        itens.push(...(data || []));
        if (!data || data.length < 1000) return itens;
      }
    };
    const [alunas, historico, estudos] = await Promise.all([
      lerPaginas(() => banco.from("alunas").select("nome,turma,ativo").order("nome")),
      lerPaginas(() => banco.from("historico_geral").select("id,Data,Aluna,Tipo,Status,Dificuldades").in("Data", datas).order("id")),
      consultarEstudos({datas:datas.filter(d=>d.includes('/'))})
    ]);
    const inferidas=(await frequenciaAntiga(banco)).filter(r=>datas.includes(r.Data));
    return { alunas, historico: consolidarChamadas([...historico,...inferidas]), estudos };
  }

  async function dadosImportacaoHistorico() {
    const banco=await obterCliente();
    const estrutura=await banco.from('historico_geral').select('importacao_chave').limit(1);
    if(estrutura.error)throw new Error('Não foi possível preparar a importação. Confira as permissões e execute 016_importacao_historico.sql no Supabase deste GEM.',{cause:estrutura.error});
    const pessoas=await dadosPessoas();const historico=[];
    for(let inicio=0;;inicio+=500){
      const r=await banco.from('historico_geral').select('Aluna,Data,Tipo,importacao_chave').order('id').range(inicio,inicio+499);
      if(r.error)throw new Error('Não foi possível conferir os registros existentes.',{cause:r.error});
      historico.push(...(r.data||[]));if((r.data||[]).length<500)break;
    }
    return {alunas:pessoas.alunas,historico};
  }
  async function importarHistoricoAntigo(itens,mapeamento) {
    const sessao=await restaurarSessao();
    if(sessao?.role!=='Secretaria')throw new Error('A importação está disponível somente para a Secretaria. Entre novamente.');
    const base=await dadosImportacaoHistorico();
    const nomes=new Set(base.alunas.map(a=>a.nome));
    if(Object.values(mapeamento).some(n=>n&&!nomes.has(n)))throw new Error('Uma aluna não está mais no cadastro. Recarregue a prévia.');
    const preparados=window.ImportacaoHistorico.preparar(itens,mapeamento,base.historico);
    if(preparados.some(p=>p.erro))throw new Error('O histórico mudou ou há pendências. Atualize a prévia antes de importar.');
    if(!preparados.length)throw new Error('Selecione ao menos um registro válido.');
    const banco=await obterCliente();
    const r=await banco.from('historico_geral').insert(preparados.map(p=>p.registro),{count:'exact'});
    if(r.error)throw new Error('A importação não foi confirmada. Recarregue a prévia para conferir antes de tentar novamente.',{cause:r.error});
    if(r.count!==preparados.length)throw new Error('O banco não confirmou a quantidade importada. Recarregue a prévia antes de tentar novamente.');
    return r.count;
  }

  async function dadosAnalitico() {
    const banco = await obterCliente();
    // Consulta a base do GEM atual, sem restringir à professora logada.
    // Paginação evita que registros antigos e alunas desapareçam pelo limite da API.
    const lerTodos = async (consulta) => {
      const registros = [];
      for (let inicio = 0; ; inicio += 500) {
        const pagina = await consulta().range(inicio, inicio + 499);
        if (pagina.error) return { data: null, error: pagina.error };
        registros.push(...(pagina.data || []));
        if ((pagina.data || []).length < 500) return { data: registros, error: null };
      }
    };
    const [historico, alunas, avaliacoes, notas, estudos, objetivos] = await Promise.all([
      lerTodos(() => banco.from("historico_geral").select("*").order("id", { ascending: false })),
      lerTodos(() => banco.from("alunas").select("*").order("nome")),
      lerTodos(() => banco.from("avaliacoes").select("*").order("id")),
      lerTodos(() => banco.from("avaliacao_notas").select("*").order("id")),
      consultarEstudos().then(data=>({data})),
      banco.from("objetivos_pedagogicos").select("*")
    ]);
    if (historico.error || alunas.error) throw new Error(`Não foi possível carregar o analítico: ${(historico.error || alunas.error).message || "verifique as permissões."}`);
    return { erroBoletim: (avaliacoes.error || notas.error)?.message || ((avaliacoes.error || notas.error) ? "Falha ao consultar notas" : ""), historico: completarFaltasAntigas(historico.data || [], alunas.data || []), alunas: alunas.data || [], avaliacoes: avaliacoes.data || [], notas: notas.data || [], estudos: estudos.error ? [] : estudos.data || [], objetivos: objetivos.error ? [] : objetivos.data || [] };
  }

  async function dadosExportacaoRelatorio() {
    const banco = await obterCliente();
    const [historico, alunas] = await Promise.all([
      banco.from("historico_geral").select("id,Data,Aluna,Tipo,Instrutora,Licao_Atual,Dificuldades,Observacao,Status").order("id", { ascending: false }),
      banco.from("alunas").select("nome,ativo").order("nome")
    ]);
    if (historico.error || alunas.error) throw new Error("Não foi possível carregar os conteúdos para a exportação.");
    return { historico: historico.data || [], alunas: alunas.data || [] };
  }

  async function salvarObjetivoPedagogico({ aluna, texto, professora }) {
    const banco = await obterCliente();
    if (!String(aluna || "").trim()) throw new Error("Escolha a aluna antes de salvar o objetivo.");
    const registro = { aluna: String(aluna).trim(), texto: String(texto || "").trim(), professora: String(professora || "Secretaria").trim() };
    const { error } = await banco.from("objetivos_pedagogicos").upsert(registro, { onConflict: "aluna" });
    if (error) throw new Error(error.code === "42P01" ? "A tabela de objetivos pedagógicos ainda não existe nesta base do GEM." : "Não foi possível salvar o objetivo pedagógico.");
  }

  async function dadosCorrecoesLicoes() {
    const banco = await obterCliente();
    const [historico, alunas, secretarias] = await Promise.all([
      // A Secretaria corrige folhas avulsas de Teoria encaminhadas para ela
      // e as apostilas de Prática. Somente os métodos voltam à professora.
      // Casa_Apostila_Prof é lida também para trazer para a Secretaria as
      // apostilas cadastradas antes desta regra ser corrigida no PWA.
      banco.from("historico_geral").select("*").in("Tipo", ["Casa_Teoria", "Casa_Apostila", "Casa_Apostila_Prof"]).order("id", { ascending: false }),
      banco.from("alunas").select("*").order("nome"),
      banco.from("secretarias").select("*").order("nome")
    ]);
    if (historico.error || alunas.error) throw new Error(`Não foi possível carregar as correções: ${(historico.error || alunas.error).message || "verifique as permissões."}`);
    return { historico: historico.data || [], alunas: alunas.data || [], secretarias: secretarias.error ? [] : secretarias.data || [] };
  }

  async function dadosAjustes() {
    const banco = await obterCliente();
    const [historico, alunas] = await Promise.all([
      banco.from("historico_geral").select("*").order("id", { ascending: false }),
      banco.from("alunas").select("nome,ativo").order("nome")
    ]);
    if (historico.error || alunas.error) throw new Error(`Não foi possível carregar os ajustes: ${(historico.error || alunas.error).message || "verifique as permissões."}`);
    return { historico: historico.data || [], alunas: alunas.data || [] };
  }

  async function contarRegistrosOrfaos() {
    const banco = await obterCliente();
    const { data, error } = await banco.from("historico_geral").select("id").is("Tipo", null);
    if (error) throw new Error("Não foi possível consultar os registros órfãos.", { cause: error });
    return (data || []).length;
  }

  async function limparRegistrosOrfaos() {
    const banco = await obterCliente();
    const { error } = await banco.from("historico_geral").delete().is("Tipo", null);
    if (error) throw new Error("Não foi possível apagar os registros órfãos.", { cause: error });
  }

  async function removerRegistroHistorico(id) {
    if (!id) throw new Error("Registro inválido.");
    const banco = await obterCliente();
    const { error } = await banco.from("historico_geral").delete().eq("id", id);
    if (error) throw new Error("Não foi possível apagar este registro.", { cause: error });
  }

  async function dadosAuditoriaRodizio() {
    const banco = await obterCliente();
    const [calendario, fixas] = await Promise.all([
      banco.from("calendario").select("id,escala").order("id", { ascending: true }),
      banco.from("professoras_fixas").select("aluna,professora")
    ]);
    if (calendario.error) throw new Error("Não foi possível carregar as escalas salvas para a auditoria.", { cause: calendario.error });
    if (fixas.error && !["42P01", "PGRST205"].includes(fixas.error.code)) throw new Error("Não foi possível carregar as professoras fixas para a auditoria.");
    return { escalas: calendario.data || [], fixas: fixas.data || [] };
  }

  async function atualizarCorrecaoLicao(id, { status, observacao, secretaria, data }) {
    const banco = await obterCliente(); const { error } = await banco.from("historico_geral").update({ Status: status, Observacao: observacao ? `Sec: ${observacao}` : "", Secretaria: secretaria, Data: data }).eq("id", id);
    if (error) throw new Error("Não foi possível atualizar a correção.", { cause: error });
  }

  async function criarCorrecaoLicao({ aluna, tipo, licao, status, observacao, secretaria, data }) {
    const banco = await obterCliente(); const { error } = await banco.from("historico_geral").insert({ Aluna: aluna, Tipo: tipo, Data: data, Secretaria: secretaria, Licao_Casa: licao, Status: status, Observacao: observacao || "" });
    if (error) throw new Error("Não foi possível registrar a atividade.", { cause: error });
  }

  async function dadosLogistica() {
    const banco = await obterCliente(); const { data, error } = await banco.from("modelos_logistica").select("*").order("vigencia_inicio", { ascending: false });
    if (error) throw new Error(`Não foi possível carregar modelos: ${error.message || "execute a migration de logística."}`, { cause: error }); return data || [];
  }

  async function salvarModeloLogistica({ id, nome, vigenciaInicio, configuracao, status = "rascunho" }) {
    const banco = await obterCliente(); const dados = { nome, vigencia_inicio: vigenciaInicio, configuracao, status, updated_at: new Date().toISOString() };
    if (id) dados.id = id;
    const { data, error } = await banco.from("modelos_logistica").upsert(dados, { onConflict: "id" }).select().maybeSingle();
    if (error) throw new Error(`Não foi possível salvar o modelo: ${error.message || "execute a migration de logística."}`, { cause: error });
    return data;
  }

  async function alterarStatusModelo(id, status) {
    const agora = new Date();
    const hoje = `${agora.getFullYear()}-${String(agora.getMonth() + 1).padStart(2, "0")}-${String(agora.getDate()).padStart(2, "0")}`;
    const banco = await obterCliente();
    const dados = { status, updated_at: agora.toISOString(), vigencia_fim: status === "encerrado" ? hoje : null };
    const { error } = await banco.from("modelos_logistica").update(dados).eq("id", id);
    if (error) throw new Error("Não foi possível alterar o status do modelo.", { cause: error });
    return dados;
  }

  async function removerModeloLogistica(id) {
    if (!id) throw new Error("Modelo inválido.");
    const banco = await obterCliente();
    const { error } = await banco.from("modelos_logistica").delete().eq("id", id);
    if (error) throw new Error("Não foi possível excluir o modelo.", { cause: error });
  }

  function dataBr(iso) {
    if (!iso) return "";
    const [ano, mes, dia] = String(iso).split("-");
    return ano && mes && dia ? `${dia}/${mes}/${ano}` : String(iso);
  }

  function tipoDaAula(valor, detalhe) {
    if (detalhe?.tipo) return detalhe.tipo;
    const texto = normalizar(valor);
    if (texto.includes("SALA 8")) return "Teoria";
    if (texto.includes("SALA 9")) return "Solfejo Melódico";
    return "Prática";
  }

  async function rodizioProximoSabado(dataIso) {
    const banco=await obterCliente();
    const {data:calendario,error}=await banco.from('calendario').select('id, escala, modelo_logistica_id').eq('id',dataBr(dataIso)).maybeSingle();
    if(error)throw new Error('Não foi possível carregar o rodízio do próximo sábado.',{cause:error});
    const escala=calendario?.escala||[];
    if(!escala.length)return {escala:[],atividades:[]};
    const pessoas=await banco.from('alunas').select('nome,ativo,turma');
    if(pessoas.error)throw new Error('Não foi possível conferir as alunas do rodízio.',{cause:pessoas.error});
    const inativas=new Set((pessoas.data||[]).filter(a=>a.ativo===false).map(a=>a.nome));
    const filtrada=escala.filter(l=>!inativas.has(l.Aluna)).map(l=>{
      const linha={...l,_detalhes:{...l._detalhes}};
      for(const h of Object.keys(l).filter(k=>!['Aluna','_detalhes'].includes(k)))linha._detalhes[h]={...l._detalhes?.[h],tipo:tipoDaAula(l[h],l._detalhes?.[h]),turma:l._detalhes?.[h]?.turma||(pessoas.data||[]).find(a=>a.nome===l.Aluna)?.turma||''};
      return linha;
    });
    let atividades=[];
    if(filtrada.some(l=>Object.values(l._detalhes).some(d=>(d.componentes?.length>1||(d.atividade_secretaria&&d.responsavel_papel==='Professora'&&normalizar(d.tipo)==='PRATICA')||/PRATICA.*SOLFEJO|SOLFEJO.*PRATICA/.test(normalizar(d.tipo)))&&!Object.keys(d.horarios_componentes||{}).length))){
      const modelos=await dadosLogistica();
      const modelo=calendario.modelo_logistica_id?modelos.find(m=>m.id===calendario.modelo_logistica_id):modeloParaData(modelos,dataIso);
      atividades=modelo?.configuracao?.atividades||[];
    }
    return {escala:filtrada,atividades};
  }

  async function agendaProfessora(professora, dataIso) {
    const banco = await obterCliente();
    const data = dataBr(dataIso);
    const { data: calendario, error } = await banco.from("calendario").select("id, escala, modelo_logistica_id").eq("id", data).maybeSingle();
    if (error) throw new Error("Não foi possível carregar a agenda desta data.", { cause: error });
    const escala = calendario?.escala || [];
    if (!escala.length) return [];
    const { data: alunas } = await banco.from("alunas").select("nome, turma, foto_path");
    const turmaPorAluna = Object.fromEntries((alunas || []).map((aluna) => [aluna.nome, aluna.turma]));
    const fotoPorAluna = {};
    await Promise.all((alunas || []).filter((aluna) => aluna.foto_path).map(async (aluna) => {
      // Uma foto antiga, removida ou sem acesso não pode impedir a professora
      // de abrir a agenda. Nesse caso a interface mostra as iniciais da aluna.
      try {
        const url = await urlAssinadaEmCache(banco, "fotos_alunas", aluna.foto_path);
        if (url) fotoPorAluna[aluna.nome] = url;
      } catch (_) { /* foto indisponível: mantém a agenda funcional */ }
    }));
    // Escalas novas preservam os horários por componente. Nas antigas,
    // consulta o modelo vinculado (ou vigente na data), sem minutos fixos.
    let atividadesModelo = [];
    const precisaModelo = escala.some((linha) => Object.values(linha._detalhes || {}).some((detalhe) =>
      (detalhe.componentes?.length > 1 || (detalhe.atividade_secretaria && detalhe.responsavel_papel === 'Professora' && normalizar(detalhe.tipo) === 'PRATICA') || /PRATICA.*SOLFEJO|SOLFEJO.*PRATICA/.test(normalizar(detalhe.tipo)))
      && !Object.keys(detalhe.horarios_componentes || {}).length
    ));
    if (precisaModelo) {
      try {
        const modelos = await dadosLogistica();
        const modelo = calendario.modelo_logistica_id
          ? modelos.find((item) => item.id === calendario.modelo_logistica_id)
          : modeloParaData(modelos, dataIso);
        atividadesModelo = modelo?.configuracao?.atividades || [];
      } catch (_) { /* Sem duração confirmada, mantém o horário do bloco. */ }
    }
    const nomeNormalizado = normalizar(professora);
    const aulas = [];
    const vistas = new Set();
    for (const linha of escala) {
      const detalhes = linha._detalhes || {};
      for (const horario of Object.keys(linha)) {
        if (["Aluna", "_detalhes"].includes(horario)) continue;
        const conteudo = String(linha[horario] || "");
        const extra = detalhes[horario];
        if (extra?.atividade_secretaria) {
          if (extra.responsavel_papel === 'Professora' && extra.responsavel && normalizar(extra.responsavel) === nomeNormalizado) {
            const pratica = /^(PRATICA|PRATICA\s*\+\s*SOLFEJO|SOLFEJO\s*\+\s*PRATICA)$/.test(normalizar(extra.tipo));
            const componentes = pratica ? ['Solfejo','Prática'] : [extra.tipo];
            const horarios = window.RodizioEngine?.horariosComponentes?.(horario, componentes, atividadesModelo) || {};
            for (const tipo of componentes) aulas.push({ horario: extra.horarios_componentes?.[tipo] || horarios[tipo] || horario, tipo, local: extra.sala || conteudo.split('|')[0].trim(), individual: true,
              alunas: [linha.Aluna], fotos: { [linha.Aluna]: fotoPorAluna[linha.Aluna] || null }, turma: extra.turma || turmaPorAluna[linha.Aluna] || '', atividade_secretaria: true });
          }
          continue;
        }
        if (!conteudo || !normalizar(conteudo).includes(nomeNormalizado)) continue;
        const detalhe = detalhes[horario] || {};
        const tipoDaEscala = tipoDaAula(conteudo, detalhe);
        const detalheCombinado = /PRATICA.*SOLFEJO|SOLFEJO.*PRATICA/.test(normalizar(tipoDaEscala));
        const ehIndividual = Boolean(detalhe.individual) || detalheCombinado;
        // Escalas antigas trazem apenas "Prática + Solfejo" no detalhe. Para
        // a agenda da professora isso são duas aulas diferentes: assim a tela
        // de Solfejo nunca recebe as correções de Método/Prática.
        const componentes = ehIndividual && Array.isArray(detalhe.componentes)
          ? detalhe.componentes
          : detalheCombinado
            ? ["Solfejo", "Prática"]
            : [tipoDaEscala];
        const horariosPorTipo = Object.keys(detalhe.horarios_componentes || {}).length
          ? detalhe.horarios_componentes
          : window.RodizioEngine?.horariosComponentes?.(horario, componentes, atividadesModelo) || {};
        for (const tipo of componentes) {
          const professorasComponentes = detalhe.professoras_componentes || {};
          if (professorasComponentes[tipo] && normalizar(professorasComponentes[tipo]) !== nomeNormalizado) continue;
          const individual = ehIndividual || tipo === "Prática";
          const chave = individual ? `${horario}|${tipo}|${linha.Aluna}` : `${horario}|${tipo}|${conteudo}`;
          if (vistas.has(chave)) continue;
          vistas.add(chave);
          const alunasDaAula = individual ? [linha.Aluna] : escala.filter((outra) => !outra._detalhes?.[horario]?.atividade_secretaria && String(outra[horario] || "") === conteudo).map((outra) => outra.Aluna).filter(Boolean);
          aulas.push({ horario: horariosPorTipo[tipo] || horario, tipo, local: conteudo.split("|")[0].trim(), individual, alunas: alunasDaAula, fotos: Object.fromEntries(alunasDaAula.map((aluna) => [aluna, fotoPorAluna[aluna] || null])), turma: turmaPorAluna[linha.Aluna] || "" });
        }
      }
    }
    return aulas.sort((a, b) => a.horario.localeCompare(b.horario));
  }

  async function salvarRegistroAula({ dataIso, instrutora, tipo, alunas, material, conteudo, dificuldades, observacao, registrosPorAluna, casaTipo, licaoCasa, observacaoCasa = "", limparCasas = [] }) {
    const banco = await obterCliente(); const data = dataBr(dataIso), disciplina = tipo === "Canto" ? "Solfejo Melódico" : tipo;
    if (!alunas?.length) throw new Error("Selecione ao menos uma aluna.");
    if (!material?.trim() && !conteudo?.trim()) throw new Error("Informe o material usado hoje.");
    conteudo = String(conteudo || "").trim();
    for (const aluna of alunas) {
      const registroIndividual = registrosPorAluna?.[aluna] || {};
      const tipoAnalise = `Analise_${disciplina}`;
      const existente = await banco.from("historico_geral").select("id,Licao_Atual").eq("Aluna", aluna).eq("Data", data).eq("Tipo", tipoAnalise).eq("Instrutora", instrutora).order("id", { ascending: false });
      const dificuldadesDaAluna = registroIndividual.dificuldades ?? dificuldades ?? [];
      const temDificuldade = dificuldadesDaAluna.some((dificuldade) => String(dificuldade).trim() && String(dificuldade).trim() !== "Não apresentou dificuldades");
      const registro = {
        Aluna: aluna, Data: data, Instrutora: instrutora, Tipo: tipoAnalise,
        Licao_Atual: material ? `${material}: ${conteudo}` : conteudo,
        Dificuldades: dificuldadesDaAluna,
        Observacao: registroIndividual.observacao ?? observacao ?? "",
        Status: temDificuldade ? "Realizada - com dificuldades" : "Realizada - sem pendência"
      };
      // Em uma mesma aula a professora pode registrar mais de um material.
      // Só atualizamos o cartão que corresponde ao mesmo material, como no app.py.
      const existenteMesmoMaterial = (existente.data || []).find((item) => !material || String(item.Licao_Atual || "").trim().startsWith(`${material}:`));
      const salvar = existenteMesmoMaterial ? await banco.from("historico_geral").update(registro).eq("id", existenteMesmoMaterial.id) : await banco.from("historico_geral").insert(registro);
      if (salvar.error) throw new Error(`Não foi possível salvar o registro de ${aluna}.`, { cause: salvar.error });

      // Solfejo e Solfejo Melódico são conferidos no próprio registro da aula.
      // Não existe uma tela de “passou/não passou”: a aula seguinte encerra o
      // estudo anterior e registra naturalmente a nova lição para casa.
      if (["Solfejo", "Solfejo Melódico"].includes(disciplina)) {
        const tipoEstudo = disciplina === "Solfejo" ? "Casa_MSA" : "Casa_Canto";
        const { data: licoesMsa, error: erroMsa } = await banco.from("historico_geral")
          .select("id,Status").eq("Aluna", aluna).eq("Tipo", tipoEstudo);
        if (erroMsa) throw new Error(`A aula foi salva, mas não foi possível atualizar o estudo de ${aluna}.`, { cause: erroMsa });
        const statusFinal = ["Resolvido", "Realizada", "Realizada - sem pendência", "Realizadas - sem pendência"];
        const naoRealizou = dificuldadesDaAluna.some((dificuldade) => normalizar(dificuldade).includes("NAO REALIZOU"));
        const pendentesMsa = (licoesMsa || []).filter((licao) => !statusFinal.includes(String(licao.Status || "")));
        for (const licao of pendentesMsa) {
          const atualizacao = await banco.from("historico_geral")
            .update({ Status: naoRealizou ? "Não resolvido" : "Resolvido", Observacao: registro.Observacao })
            .eq("id", licao.id);
          if (atualizacao.error) throw new Error(`A aula foi salva, mas não foi possível atualizar o estudo de ${aluna}.`, { cause: atualizacao.error });
        }
      }
      const tipoCasa = casaTipo ? `Casa_${casaTipo}` : "";
      if (tipoCasa && licaoCasa?.trim()) {
        const pendente = await banco.from("historico_geral").select("id").eq("Aluna", aluna).eq("Data", data).eq("Tipo", tipoCasa).order("id", { ascending: false }).limit(1);
        const casa = { Aluna: aluna, Data: data, Instrutora: instrutora, Tipo: tipoCasa, Licao_Atual: "Definido", Licao_Casa: licaoCasa.trim(), Dificuldades: [], Observacao: String(observacaoCasa || "").trim(), Status: "Pendente" };
        const salvarCasa = pendente.data?.[0] ? await banco.from("historico_geral").update(casa).eq("id", pendente.data[0].id) : await banco.from("historico_geral").insert(casa);
        if (salvarCasa.error) throw new Error(`A aula foi salva, mas não foi possível registrar a lição de ${aluna}.`, { cause: salvarCasa.error });
      }
      // Reabrir uma aula e remover/trocar a lição precisa refletir no mesmo
      // histórico. No Streamlit, uma lição apagada não fica pendente para
      // sempre; fazemos a mesma limpeza limitada à disciplina da tela atual.
      const tiposRemover = [...new Set([...(limparCasas || []), ...(tipoCasa && !String(licaoCasa || "").trim() ? [tipoCasa] : [])])]
        .filter((tipo) => tipo && tipo !== (String(licaoCasa || "").trim() ? tipoCasa : ""));
      for (const tipoRemover of tiposRemover) {
        const apagarCasa = await banco.from("historico_geral").delete().eq("Aluna", aluna).eq("Data", data).eq("Tipo", tipoRemover);
        if (apagarCasa.error) throw new Error(`A aula foi salva, mas não foi possível atualizar a lição de ${aluna}.`, { cause: apagarCasa.error });
      }
    }
  }

  // Prática é diferente das demais disciplinas: uma mesma aula pode trabalhar
  // Apostila e mais de um método. Cada material vira seu próprio registro
  // Analise_Prática, exatamente como ocorre no app.py, para não misturar
  // páginas, dificuldades e exercícios de livros diferentes.
  async function salvarRegistrosPratica({ dataIso, instrutora, aluna, materiais, licoesCasa = [], observacao = "", preservarOutrosMateriais = false }) {
    const nomeCanonico = valor => /^meu piano e divertido(?:\s+1)?$/.test(String(valor || '').normalize('NFD').replace(/[\u0300-\u036f]/g,'').trim().toLowerCase().replace(/\s+/g,' ')) ? 'Meu piano é divertido 1' : String(valor || '').trim();
    const conteudoCanonico = valor => {const partes=String(valor || '').split(':');return nomeCanonico(partes.shift()) + ':' + partes.join(':');};
    materiais=(materiais||[]).map(item=>{
      if(String(item.material).trim().toLowerCase()==='apostila' && item.licaoPendenteTexto && (item.licaoPendenteId || item.correcaoApostilaAutomatica)) {
        if(!['Resolvido','Resolvido com pendências','Não resolvido','Não trouxe a apostila/atividade'].includes(item.resultadoLicao)) throw new Error('Selecione o Resultado da correção da Apostila. O conteúdo para a próxima aula é opcional.');
        return {...item,conteudo:String(item.licaoPendenteTexto).trim(),dificuldades:[],exercicios:[],somenteCorrecao:true};
      }
      return item;
    });
    // Valide todos os cartões antes de consultar ou alterar registros existentes.
    for (const [indice, item] of (materiais || []).entries()) {
      if (!String(item?.material || '').trim()) throw new Error(`Selecione o método ou a Apostila no material ${indice + 1}. Se não for usá-lo, remova esse cartão.`);
      if (!String(item?.conteudo || '').trim() && String(item.material).trim().toLowerCase() !== 'apostila') throw new Error(`Informe a lição ou o conteúdo trabalhado em ${item.material}. Se não for usá-lo, remova esse cartão.`);
      if (String(item?.material || "").trim().toLowerCase() !== "apostila" || item.somenteCorrecao) continue;
      const conteudo = String(item.conteudo || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
      if (!/\b(?:paginas?|pags?|p)\.?\s*[:\-]?\s*[1-9]\d*\b/.test(conteudo)) {
        throw new Error("Informe a página da Apostila de Prática. Ex.: página 18, lições 1 e 2.");
      }
      const temLicoes = /\b(?:licao|licoes|exercicio|exercicios|atividades?)\s*[:\-]?\s*\S+/.test(conteudo)
        || (item.exercicios || []).some((exercicio) => String(exercicio?.exercicio || "").trim());
      if (!temLicoes) throw new Error("Informe também as lições ou exercícios da Apostila de Prática. Ex.: página 18, lições 1 e 2.");
    }
    const banco = await obterCliente();
    const data = dataBr(dataIso);
    const lista = (materiais || []).filter((item) => String(item?.material || "").trim() && String(item?.conteudo || "").trim());
    if (!aluna || !lista.length) throw new Error("Informe ao menos um método/apostila e a página ou lição trabalhada.");
    const materiaisRepetidos = lista.map(item => nomeCanonico(item.material).toLocaleLowerCase('pt-BR')).filter((nome, indice, nomes) => nomes.indexOf(nome) !== indice);
    if (materiaisRepetidos.length) throw new Error("O mesmo método ou Apostila só pode ser registrado uma vez nesta aula. Para passar duas ou mais lições, use “Acrescentar outra lição” na área de lições de casa.");

    // O cartão de um material pode ser removido ao corrigir um registro já
    // salvo. Espelhamos o editor do Streamlit: o método removido deixa de
    // existir no histórico daquela aula, inclusive sua lição pendente.
    const { data: registrosDoDia, error: erroRegistrosDoDia } = await banco.from("historico_geral").select("id,Licao_Atual")
      .eq("Aluna", aluna).eq("Data", data).eq("Tipo", "Analise_Prática").eq("Instrutora", instrutora);
    if (erroRegistrosDoDia) throw new Error("Não foi possível preparar a atualização dos materiais de Prática.", { cause: erroRegistrosDoDia });
    const materiaisAtuais = new Set(lista.map((item) => String(item.material).trim()));
    const licoesAtuais = new Set(lista.map((item) => `${String(item.material).trim()}: ${String(item.conteudo).trim()}`));
    for (const registro of (registrosDoDia || [])) {
      const materialAnterior = nomeCanonico(String(registro.Licao_Atual || "").split(":", 1)[0]);
      if (preservarOutrosMateriais && !materiaisAtuais.has(materialAnterior)) continue;
      if (!materialAnterior || licoesAtuais.has(conteudoCanonico(registro.Licao_Atual).trim())) continue;
      const apagarAnalise = await banco.from("historico_geral").delete().eq("id", registro.id);
      if (apagarAnalise.error) throw new Error(`Não foi possível remover o material ${materialAnterior}.`, { cause: apagarAnalise.error });
      if (materiaisAtuais.has(materialAnterior)) continue;
      const tipoCasaAnterior = materialAnterior === "Apostila" ? "Casa_Apostila" : `Casa_Metodo_${materialAnterior}`;
      const apagarCasa = await banco.from("historico_geral").delete().eq("Aluna", aluna).eq("Data", data).eq("Tipo", tipoCasaAnterior);
      if (apagarCasa.error) throw new Error(`O material foi removido, mas não foi possível remover sua lição de casa.`, { cause: apagarCasa.error });
      const apagarExercicios = await banco.from("exercicios_registro").delete().eq("aluna", aluna).eq("data", data).eq("disciplina", "Prática").eq("material", materialAnterior);
      if (apagarExercicios.error && apagarExercicios.error.code !== "42P01") throw new Error(`O material foi removido, mas não foi possível remover seus exercícios.`);
    }

    const exerciciosLimpos = new Set();
    for (const item of lista) {
      const material = String(item.material).trim();
      const conteudo = String(item.conteudo).trim();
      const tipoAnalise = "Analise_Prática";
      // O Analítico usa o registro principal de Prática. Por isso as
      // dificuldades informadas nos exercícios precisam acompanhar também o
      // material, exatamente como no fluxo do app.py.
      const dificuldadesDosExercicios = (item.exercicios || [])
        .flatMap((exercicio) => Array.isArray(exercicio?.dificuldades) ? exercicio.dificuldades : []);
      const dificuldadesDoMaterial = Array.from(new Set([
        ...(Array.isArray(item.dificuldades) ? item.dificuldades : []),
        ...dificuldadesDosExercicios
      ].map((dificuldade) => String(dificuldade || "").trim()).filter(Boolean)));
      const temDificuldade = dificuldadesDoMaterial
        .some((dificuldade) => dificuldade !== "Não apresentou dificuldades");
      const { data: anteriores, error: erroAnteriores } = await banco.from("historico_geral").select("id,Licao_Atual,Observacao")
        .eq("Aluna", aluna).eq("Data", data).eq("Tipo", tipoAnalise).eq("Instrutora", instrutora).order("id", { ascending: false });
      if (erroAnteriores) throw new Error("Não foi possível conferir o registro de Prática já salvo.", { cause: erroAnteriores });
      const existente = (anteriores || []).find((registro) => conteudoCanonico(registro.Licao_Atual).trim() === `${material}: ${conteudo}`);
      const correcaoAnterior = String(existente?.Observacao || '').split('\nCorreção da lição:')[1];
      const observacaoDoRegistro = String(item.observacao ?? observacao ?? "").trim();
      const notaDaCorrecao = String(item.observacaoCorrecao || "").trim();
      const correcaoAtual = item.resultadoLicao
        ? `${item.resultadoLicao} — ${String(item.licaoPendenteTexto || conteudo).trim()}${notaDaCorrecao && notaDaCorrecao !== observacaoDoRegistro ? ' — ' + notaDaCorrecao : ''}`
        : correcaoAnterior;
      const registro = {
        Aluna: aluna, Data: data, Instrutora: instrutora, Tipo: tipoAnalise,
        Licao_Atual: `${material}: ${conteudo}`,
        Dificuldades: dificuldadesDoMaterial,
        Observacao: observacaoDoRegistro + (correcaoAtual ? '\nCorreção da lição: ' + correcaoAtual.trim() : ''),
        Status: item.somenteCorrecao ? item.resultadoLicao : temDificuldade ? "Realizada - com dificuldades" : "Realizada - sem pendência"
      };
      const salvar = existente
        ? await banco.from("historico_geral").update(registro).eq("id", existente.id)
        : await banco.from("historico_geral").insert(registro);
      if (salvar.error) throw new Error(`Não foi possível salvar o registro de ${material}.`, { cause: salvar.error });

      // A correção do método é feita dentro do registro de Prática (como no
      // app.py). O conteúdo e as dificuldades ficam na análise de hoje; o
      // item de casa anterior recebe somente o resultado e a observação.
      if (item.licaoPendenteId && item.resultadoLicao) {
        const statusCorrecao = {
          "Passou": "Resolvido",
          "Não passou": "Não resolvido",
          "Estudar mais": "Resolvido com pendências",
          "Resolvido": "Resolvido",
          "Resolvido com pendências": "Resolvido com pendências",
          "Não resolvido": "Não resolvido",
          "Não trouxe a apostila/atividade": "Não trouxe a apostila/atividade"
        }[item.resultadoLicao];
        if (statusCorrecao) {
          const atualizarCorrecao = await banco.from("historico_geral").update({
            Status: statusCorrecao,
            Observacao: String(item.observacaoCorrecao || "").trim()
          }).eq("id", item.licaoPendenteId);
          if (atualizarCorrecao.error) throw new Error(`O registro de ${material} foi salvo, mas não foi possível atualizar a lição anterior.`, { cause: atualizarCorrecao.error });
        }
      }
      // Registros antigos podem ter conteúdo de Apostila sem a lição de casa
      // correspondente. Ao a professora informar o resultado, criamos o item
      // de acompanhamento: só "Resolvido" fica fora da fila da Secretaria.
      if (!item.licaoPendenteId && item.correcaoApostilaAutomatica && item.resultadoLicao && item.licaoPendenteTexto) {
        const statusCorrecao = {
          "Resolvido": "Resolvido",
          "Resolvido com pendências": "Resolvido com pendências",
          "Não resolvido": "Não resolvido"
        }[item.resultadoLicao];
        if (statusCorrecao) {
          // Casa_Apostila_Prof é também lida pela Secretaria, mas não entra
          // na limpeza das novas lições de casa da aula atual. Assim a
          // correção automática não se perde ao salvar o registro.
          const { data: existenteAutomatico, error: erroBuscaAutomatica } = await banco.from("historico_geral").select("id")
            .eq("Aluna", aluna).eq("Data", data).eq("Tipo", "Casa_Apostila_Prof").eq("Licao_Casa", String(item.licaoPendenteTexto).trim()).limit(1);
          if (erroBuscaAutomatica) throw new Error("Não foi possível preparar a correção da Apostila.", { cause: erroBuscaAutomatica });
          const correcaoAutomatica = {
            Aluna: aluna, Data: data, Instrutora: instrutora, Tipo: "Casa_Apostila_Prof",
            Licao_Atual: "Definido", Licao_Casa: String(item.licaoPendenteTexto).trim(), Dificuldades: [],
            Observacao: String(item.observacaoCorrecao || "").trim(), Status: statusCorrecao
          };
          const salvarAutomatica = existenteAutomatico?.[0]
            ? await banco.from("historico_geral").update(correcaoAutomatica).eq("id", existenteAutomatico[0].id)
            : await banco.from("historico_geral").insert(correcaoAutomatica);
          if (salvarAutomatica.error) throw new Error("O registro foi salvo, mas não foi possível registrar a correção da Apostila.", { cause: salvarAutomatica.error });
        }
      }

      // Mantém os exercícios separados para consulta futura, mas as suas
      // dificuldades também estão agregadas acima — o Analítico lê o registro
      // principal, como no Streamlit.
      if (!item.somenteCorrecao && !exerciciosLimpos.has(material)) {
        const apagar = await banco.from("exercicios_registro").delete()
          .eq("aluna", aluna).eq("data", data).eq("disciplina", "Prática").eq("material", material);
        if (apagar.error && apagar.error.code !== "42P01") throw new Error(`Não foi possível atualizar os exercícios de ${material}.`);
        exerciciosLimpos.add(material);
      }
      const exercicios = (item.exercicios || []).filter((exercicio) => String(exercicio?.exercicio || "").trim())
        .map((exercicio, ordem) => ({
          aluna, data, instrutora, disciplina: "Prática", material,
          exercicio: String(exercicio.exercicio).trim(), dificuldades: Array.from(new Set(exercicio.dificuldades || [])), ordem
        }));
      if (exercicios.length) {
        const inserir = await banco.from("exercicios_registro").insert(exercicios);
        if (inserir.error) throw new Error(inserir.error.code === "42P01"
          ? "A tabela de exercícios ainda não existe no banco. Ela já é usada pelo app.py; confirme que está no mesmo projeto Supabase."
          : `Não foi possível salvar os exercícios de ${material}.`);
      }

    }

    // Cada linha de casa é independente. Assim a professora pode passar
    // várias lições do mesmo método ou da Apostila sem duplicar o material
    // trabalhado no registro da aula.
    const { data: casasAnteriores, error: erroCasasAnteriores } = await banco.from("historico_geral").select("id,Tipo")
      .eq("Aluna", aluna).eq("Data", data).eq("Instrutora", instrutora);
    if (erroCasasAnteriores) throw new Error("O registro foi salvo, mas não foi possível preparar as lições de casa.", { cause: erroCasasAnteriores });
    const casasDaPratica = (casasAnteriores || []).filter((item) => (item.Tipo === "Casa_Apostila" || String(item.Tipo || "").startsWith("Casa_Metodo_")) && (!preservarOutrosMateriais || materiaisAtuais.has(nomeCanonico(item.Tipo === 'Casa_Apostila' ? 'Apostila' : item.Tipo.slice(12)))));
    for (const casaAnterior of casasDaPratica) {
      if(casaAnterior.Tipo==='Casa_Apostila' && lista.some(item=>item.somenteCorrecao) && !(licoesCasa||[]).some(c=>c.material==='Apostila'&&String(c.licaoCasa||'').trim())) continue;
      if(lista.some(item=>item.somenteCorrecao && String(item.licaoPendenteId)===String(casaAnterior.id))) continue;
      const apagarCasa = await banco.from("historico_geral").delete().eq("id", casaAnterior.id);
      if (apagarCasa.error) throw new Error("O registro foi salvo, mas não foi possível atualizar as lições de casa.", { cause: apagarCasa.error });
    }
    const novasCasas = (licoesCasa || []).map((item) => ({ material: String(item?.material || "").trim(), licaoCasa: String(item?.licaoCasa || "").trim(), observacao: String(item?.observacao || "").trim() }))
      .filter((item) => item.material && item.licaoCasa);
    if (novasCasas.length) {
      const salvarCasas = await banco.from("historico_geral").insert(novasCasas.map((item) => ({
        Aluna: aluna, Data: data, Instrutora: instrutora,
        Tipo: item.material === "Apostila" ? "Casa_Apostila" : `Casa_Metodo_${item.material}`,
        Licao_Atual: "Definido", Licao_Casa: item.licaoCasa, Dificuldades: [], Observacao: item.observacao, Status: "Pendente"
      })));
      if (salvarCasas.error) throw new Error("O registro foi salvo, mas não foi possível registrar as lições de casa.", { cause: salvarCasas.error });
    }
  }

  async function exerciciosDaAula({ dataIso, aluna, material }) {
    const banco = await obterCliente();
    const { data, error } = await banco.from("exercicios_registro").select("*")
      .eq("aluna", aluna).eq("data", dataBr(dataIso)).eq("disciplina", "Prática").eq("material", material).order("ordem");
    // Instalações antigas podem não ter a tabela. Não falhamos a abertura do
    // registro; apenas começamos a lista vazia e explicamos ao salvar.
    if (error && error.code !== "42P01") throw new Error("Não foi possível carregar os exercícios deste material.");
    return data || [];
  }

  async function registrosDaAula({ dataIso, instrutora, alunas }) {
    const banco = await obterCliente();
    const data = dataBr(dataIso);
    const { data: registros, error } = await banco.from("historico_geral").select("id,Aluna,Data,Tipo,Licao_Atual,Licao_Casa,Dificuldades,Observacao,Status,Instrutora")
      .eq("Data", data).eq("Instrutora", instrutora).in("Aluna", alunas || []).order("id", { ascending: true });
    if (error) throw new Error("Não foi possível carregar os registros já salvos desta aula.", { cause: error });
    return (registros || []).filter((registro) => registro.Tipo === "Material_Prática" || String(registro.Tipo || "").startsWith("Analise_") || String(registro.Tipo || "").startsWith("Casa_"));
  }

  async function contextoPratica({ aluna, alunas, dataIso }) {
    const banco = await obterCliente();
    const dataAtual = dataBr(dataIso);
    const { data, error } = await banco.from("historico_geral").select("id,Aluna,Data,Tipo,Licao_Atual,Licao_Casa,Dificuldades,Observacao,Status,Instrutora")
      .in("Aluna", alunas || [aluna]).order("id", { ascending: false });
    if (error) throw new Error("Não foi possível carregar o histórico de Prática da aluna.", { cause: error });
    const paraTempo = (valor) => {
      const texto = String(valor || "").trim();
      if (/^\d{4}-\d{2}-\d{2}/.test(texto)) return new Date(`${texto.slice(0, 10)}T12:00:00`).getTime();
      const [dia, mes, ano] = texto.split("/");
      return ano ? new Date(`${ano}-${mes}-${dia}T12:00:00`).getTime() : 0;
    };
    return (data || []).filter((registro) => paraTempo(registro.Data) < paraTempo(dataAtual)).sort((a, b) => paraTempo(b.Data) - paraTempo(a.Data) || Number(b.id) - Number(a.id));
  }

  async function licoesPendentesProfessora({ alunas, tipoAula }) {
    // Solfejo e Solfejo Melódico não têm etapa de correção separada: a lição
    // apresentada entra no próprio registro pedagógico da próxima aula.
    if (normalizar(tipoAula).includes("SOLFEJO")) return [];
    const banco = await obterCliente();
    const { data, error } = await banco.from("historico_geral").select("id,Aluna,Data,Tipo,Licao_Atual,Licao_Casa,Dificuldades,Observacao,Status,Instrutora").in("Aluna", alunas || []).order("id", { ascending: false });
    if (error) throw new Error("Não foi possível carregar as lições pendentes.", { cause: error });
    const tiposPermitidos = tipoAula === "Teoria" ? ["Casa_Teoria_Prof", "Casa_Apostila_Teoria_Prof", "Casa_Apostila_Teoria"]
      : tipoAula === "Prática" ? []
        : null;
    // Mantém na fila tudo o que ainda requer acompanhamento. Em métodos,
    // "Não passou" e "Estudar mais" já criam uma nova lição pendente para a
    // próxima aula; portanto, a versão anterior não deve duplicar a fila.
    const finalizados = ["Resolvido", "Realizada", "Realizada - sem pendência", "Realizadas - sem pendência"];
    return (data || []).filter((registro) => {
      const tipo = String(registro.Tipo || "");
      const pertence = tiposPermitidos ? (tiposPermitidos.includes(tipo) || (tipoAula === "Prática" && tipo.startsWith("Casa_Metodo_"))) : tipo.startsWith("Casa_Metodo_");
      const ehMetodo = tipo.startsWith("Casa_Metodo_");
      const baixada = finalizados.includes(registro.Status)
        || (ehMetodo && ["Resolvido com pendências", "Não resolvido"].includes(registro.Status));
      return pertence && !baixada;
    });
  }

  async function corrigirLicaoProfessora(id, { status, observacao, repetirLicao, dataIso, instrutora, licao }) {
    const banco = await obterCliente();
    // O app.py trata o resultado pedagógico dos métodos separadamente do
    // status técnico do histórico. Mantemos os dois significados: a lição
    // corrigida é baixada e, quando necessário, uma nova pendência editável é
    // criada para a próxima aula.
    const statusHistorico = ({ "Passou": "Resolvido", "Não passou": "Não resolvido", "Estudar mais": "Resolvido com pendências" })[status] || status;
    const { error } = await banco.from("historico_geral").update({ Status: statusHistorico, Observacao: String(observacao || "").trim() }).eq("id", id);
    if (error) throw new Error("Não foi possível salvar a correção da lição.", { cause: error });

    const tipo = String(licao?.Tipo || "");
    const deveRepetir = tipo.startsWith("Casa_Metodo_") && ["Não passou", "Estudar mais"].includes(status) && String(repetirLicao || "").trim();
    if (!deveRepetir) return;
    const data = dataBr(dataIso);
    const proxima = {
      Aluna: licao.Aluna,
      Data: data,
      Instrutora: instrutora || licao.Instrutora || "",
      Tipo: tipo,
      Licao_Atual: "Definido",
      Licao_Casa: String(repetirLicao).trim(),
      Dificuldades: [],
      Observacao: "",
      Status: "Pendente"
    };
    const { data: existentes, error: erroBusca } = await banco.from("historico_geral").select("id")
      .eq("Aluna", proxima.Aluna).eq("Data", data).eq("Tipo", tipo).order("id", { ascending: false }).limit(1);
    if (erroBusca) throw new Error("A correção foi salva, mas não foi possível preparar a lição de reforço.", { cause: erroBusca });
    const operacao = existentes?.[0]?.id
      ? banco.from("historico_geral").update(proxima).eq("id", existentes[0].id)
      : banco.from("historico_geral").insert(proxima);
    const { error: erroRepeticao } = await operacao;
    if (erroRepeticao) throw new Error("A correção foi salva, mas não foi possível preparar a lição de reforço.", { cause: erroRepeticao });
  }

  async function dadosAluna(aluna) {
    const banco = await obterCliente();
    const [{ data: historico, error: erroHist }, { data: feitas }] = await Promise.all([
      lerHistoricoCompleto(banco, aluna),
      banco.from("licoes_feitas_alunas").select("*").eq("aluna", aluna)
    ]);
    if (erroHist) throw new Error("Não foi possível carregar o histórico da aluna.", { cause: erroHist });
    return { historico: consolidarChamadas([...(historico || []),...(await frequenciaAntiga(banco)).filter(r=>r.Aluna===aluna)]), feitas: feitas || [] };
  }

  async function estudosServidor(parametros) {
    const resposta = await fetch('/api/estudos', { method:'POST', credentials:'same-origin', cache:'no-store',
      headers:{'Content-Type':'application/json'}, body:JSON.stringify({...parametros, gem:contextoGem.slug}) });
    const corpo = await resposta.json().catch(()=>({}));
    if (!resposta.ok) throw new Error(corpo.error || 'Não foi possível acessar os estudos. Tente novamente.');
    return corpo;
  }

  async function consultarEstudos(filtro = {}) {
    const corpo = await estudosServidor({acao:'listar', ...filtro});
    if (!Array.isArray(corpo.registros)) throw new Error('Resposta de estudos inválida.');
    return corpo.registros;
  }

  async function dadosEstudoAluna(aluna) {
    return consultarEstudos({aluna});
  }

  async function salvarEstudoDiario({aluna, dataIso, horarios}) {
    if (!aluna || !/^\d{4}-\d{2}-\d{2}$/.test(String(dataIso || ''))) throw new Error('Informe o dia do estudo.');
    const corpo = await estudosServidor({acao:'salvar', aluna, data:dataBr(dataIso), horarios});
    if (!corpo.registro || corpo.registro.aluna !== aluna || corpo.registro.data !== dataBr(dataIso)) throw new Error('O banco não confirmou o registro de estudo.');
    return corpo.registro;
  }

  async function excluirEstudoDiario({aluna, data}) {
    await estudosServidor({acao:'excluir', aluna, data});
  }

  async function marcarLicaoFeita(aluna, historicoId, feito) {
    const banco = await obterCliente();
    if (feito) {
      const { error } = await banco.from("licoes_feitas_alunas").upsert({ aluna, historico_id: String(historicoId) }, { onConflict: "aluna,historico_id" });
      if (error) throw new Error("Não foi possível marcar a lição como feita.", { cause: error });
    } else {
      const { error } = await banco.from("licoes_feitas_alunas").delete().eq("aluna", aluna).eq("historico_id", String(historicoId));
      if (error) throw new Error("Não foi possível desfazer a marcação.", { cause: error });
    }
  }

  async function boletimAluna(aluna) {
    const banco = await obterCliente();
    const [{ data: avaliacoes, error: erroAvaliacoes }, { data: notas, error: erroNotas }, { data: historico, error: erroHistorico }] = await Promise.all([
      banco.from("avaliacoes").select("*").order("data_avaliacao", { ascending: false }),
      banco.from("avaliacao_notas").select("avaliacao_id,aluna,disciplina,nota,professora").eq("aluna", aluna),
      lerHistoricoCompleto(banco, aluna)
    ]);
    if (erroAvaliacoes || erroNotas || erroHistorico) throw new Error("Não foi possível carregar o boletim.");
    const liberadas = (avaliacoes || []).filter((avaliacao) => avaliacao.boletim_liberado === true);
    const idsLiberados = new Set(liberadas.map((avaliacao) => String(avaliacao.id)));
    return { avaliacoes: liberadas, notas: (notas || []).filter((nota) => idsLiberados.has(String(nota.avaliacao_id))), historico: consolidarChamadas(historico || []) };
  }

  function horarioDoBloco(bloco, indice) {
    const inicio = String(bloco["Início"] || bloco.inicio || "").trim();
    const fim = String(bloco.Fim || bloco.fim || "").trim();
    const nome = String(bloco.Bloco || bloco.nome || `Bloco ${indice + 1}`).trim();
    return inicio && fim ? `${inicio} - ${fim} (${nome})` : nome;
  }

  async function dadosRodizio(dataIso) {
    const banco = await obterCliente();
    const data = dataBr(dataIso);
    const lerEscalasAnteriores = async () => {
      const registros = [];
      for (let inicio = 0; ; inicio += 500) {
        const pagina = await banco.from('calendario').select('id,escala').order('id', { ascending: true }).range(inicio, inicio + 499);
        if (pagina.error) return { data: null, error: { message: 'Não foi possível carregar o histórico de rodízios. Tente novamente antes de gerar uma escala.' } };
        registros.push(...(pagina.data || []));
        if ((pagina.data || []).length < 500) return { data: registros, error: null };
      }
    };
    const [modelos, alunas, professoras, calendario, folgas, anteriores, fixas] = await Promise.all([
      banco.from("modelos_logistica").select("*").order("vigencia_inicio", { ascending: false }),
      banco.from("alunas").select("nome,turma,ativo").order("nome"),
      banco.from("professoras").select("nome,ativo").order("nome"),
      banco.from("calendario").select("id,escala,modelo_logistica_id").eq("id", data).maybeSingle(),
      banco.from("folgas_professoras").select("*").eq("data", dataIso).maybeSingle(),
      lerEscalasAnteriores(),
      banco.from("professoras_fixas").select("aluna,professora")
    ]);
    const falha = [modelos, alunas, professoras, calendario, anteriores].find((resultado) => resultado.error)?.error;
    if (falha) throw new Error(`Não foi possível carregar a base do rodízio: ${falha.message || "verifique as migrations e permissões."}`, { cause: falha });
    const turmas = {};
    (alunas.data || []).filter((aluna) => aluna.ativo !== false).forEach((aluna) => {
      const turma = aluna.turma || "Sem turma";
      (turmas[turma] ||= []).push(aluna.nome);
    });
    Object.values(turmas).forEach((lista) => lista.sort());
    const professorasFixas = Object.fromEntries((fixas.data || []).filter((item) => item.aluna && item.professora).map((item) => [String(item.aluna).trim().toLowerCase(), item.professora]));
    const folgaBruta = folgas.data || null;
    let professorasDeFolga = folgaBruta?.professoras || [];
    // Alguns bancos antigos devolvem o jsonb como texto. Normalizamos aqui
    // para que o motor receba sempre uma lista real de nomes.
    if (typeof professorasDeFolga === "string") {
      try { professorasDeFolga = JSON.parse(professorasDeFolga); }
      catch (_) { professorasDeFolga = professorasDeFolga.split(","); }
    }
    if (!Array.isArray(professorasDeFolga)) professorasDeFolga = [];
    const folga = folgaBruta ? { ...folgaBruta, professoras: professorasDeFolga.map((nome) => String(nome || "").trim()).filter(Boolean) } : null;
    return { data, modelos: modelos.data || [], turmas, professoras: (professoras.data || []).filter((professora) => professora.ativo !== false).map((professora) => professora.nome), escala: calendario.data?.escala || [], modeloEscala: calendario.data?.modelo_logistica_id || null, folga, escalasAnteriores: anteriores.data || [], professorasFixas };
  }

  async function dadosFolgas() {
    const banco = await obterCliente();
    const { data, error } = await banco.from("folgas_professoras").select("*").order("data", { ascending: false });
    if (error) throw new Error(error.code === "42P01" ? "A tabela de folgas ainda não foi criada no Supabase." : "Não foi possível carregar as folgas.");
    return data || [];
  }

  async function salvarFolgas({ data, coordenadora, professoras, observacao }) {
    const banco = await obterCliente();
    const { error } = await banco.from("folgas_professoras").upsert({ data, coordenadora, professoras: professoras || [], observacao: String(observacao || "").trim() }, { onConflict: "data" });
    if (error) throw new Error("Não foi possível salvar as folgas deste sábado.", { cause: error });
  }

  async function salvarProfessorasFixas(mapa) {
    const banco = await obterCliente();
    const apagar = await banco.from("professoras_fixas").delete().neq("aluna", "");
    if (apagar.error) throw new Error("Não foi possível atualizar as professoras fixas.", { cause: apagar.error });
    const linhas = Object.entries(mapa || {}).filter(([, professora]) => professora).map(([aluna, professora]) => ({ aluna, professora }));
    if (!linhas.length) return;
    const inserir = await banco.from("professoras_fixas").insert(linhas);
    if (inserir.error) throw new Error("Não foi possível salvar as professoras fixas.", { cause: inserir.error });
  }

  async function salvarEscala(dataIso, escala, modeloId, motivoEdicao = "") {
    const banco = await obterCliente();
    const data = dataBr(dataIso);
    const existente = await banco.from("calendario").select("id,escala,modelo_logistica_id").eq("id", data).maybeSingle();
    if (existente.error) throw new Error("Não foi possível conferir a escala já salva.", { cause: existente.error });
    if (existente.data) {
      // Auditoria é adicional: se a migration ainda não tiver sido executada,
      // a edição permanece possível e o aplicativo explica isso ao usuário.
      const auditoria = await banco.from("calendario_edicoes").insert({ data_escala: data, escala_anterior: existente.data.escala || [], escala_nova: escala || [], motivo: motivoEdicao || "Correção pela Secretaria" });
      if (auditoria.error && auditoria.error.code !== "42P01") console.warn("Não foi possível registrar a auditoria da escala", auditoria.error);
      const atualizar = await banco.from("calendario").update({ escala, modelo_logistica_id: modeloId || existente.data.modelo_logistica_id }).eq("id", data);
      if (atualizar.error) throw new Error("Não foi possível salvar a correção da escala.", { cause: atualizar.error });
      return "editada";
    }
    const inserir = await banco.from("calendario").insert({ id: data, escala, modelo_logistica_id: modeloId || null });
    if (inserir.error) throw new Error("Não foi possível salvar o rodízio.", { cause: inserir.error });
    return "criada";
  }

  function modeloParaData(modelos, dataIso) {
    return (modelos || []).filter((modelo) => {
      if (!modelo.vigencia_inicio || !["programado", "vigente", "encerrado", "ativo"].includes(modelo.status)) return false;
      return modelo.vigencia_inicio <= dataIso && (modelo.status !== "encerrado" || (modelo.vigencia_fim && modelo.vigencia_fim >= dataIso));
    }).sort((a, b) => String(b.vigencia_inicio).localeCompare(String(a.vigencia_inicio)))[0] || null;
  }

  async function dadosChamada(dataIso) {
    if (!contextoGem.externo && r2Habilitado) {
      const resposta = await fetch("/api/contas-acesso", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ acao: "chamada-listar", data: dataIso }) });
      const retorno = await resposta.json().catch(() => ({}));
      if (resposta.ok) return retorno;
      throw new Error(retorno.error || "Não foi possível carregar a chamada desta data.");
    }
    const banco = await obterCliente();
    const data = dataBr(dataIso);
    const [calendario, historico] = await Promise.all([
      banco.from("calendario").select("escala").eq("id", data).maybeSingle(),
      banco.from("historico_geral").select("id,Aluna,Status,Observacao").eq("Data", data).eq("Tipo", "Chamada").order("id", { ascending: true })
    ]);
    if (calendario.error || historico.error) throw new Error("Não foi possível carregar a chamada desta data.");
    const alunas = [...new Set((calendario.data?.escala || []).map((linha) => linha.Aluna).filter(Boolean))].sort();
    const perfis = alunas.length ? await banco.from("alunas").select("nome,foto_path").in("nome", alunas) : { data: [] };
    const fotos = {}, errosFotos = [];
    if(perfis.error) errosFotos.push("Não foi possível consultar as fotos: "+(perfis.error.message || "verifique as permissões."));
    await Promise.all((perfis.data || []).filter((perfil) => perfil.foto_path).map(async (perfil) => {
      try {
        const url = await urlAssinadaEmCache(banco, "fotos_alunas", perfil.foto_path);
        if (url) fotos[perfil.nome] = url;
      } catch (erro) { errosFotos.push(perfil.nome+": "+erro.message); }
    }));
    return { alunas, chamadas: historico.data || [], fotos, errosFotos };
  }

  async function salvarChamada(dataIso, registros) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dataIso || '')) || !registros?.length) throw new Error('Carregue a data e as alunas antes de salvar a chamada.');
    if (registros.some(r => !String(r.aluna || '').trim() || !['Presente', 'Ausente', 'Justificada'].includes(r.status))) throw new Error('Confira a aluna e a situação de cada chamada.');
    if (new Set(registros.map(r=>r.aluna)).size !== registros.length) throw new Error('Há alunas repetidas nesta chamada. Recarregue a lista.');
    if (!contextoGem.externo && r2Habilitado) {
      const resposta = await fetch("/api/contas-acesso", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ acao: "chamada-salvar", data: dataIso, registros }) });
      const retorno = await resposta.json().catch(() => ({}));
      if (!resposta.ok) throw new Error(retorno.error || "Não foi possível salvar a chamada.");
      return retorno;
    }
    const banco = await obterCliente();
    const data = dataBr(dataIso);
    const anteriores = await banco.from('historico_geral').select('Aluna').eq('Data', data).eq('Tipo', 'Chamada');
    if (anteriores.error) throw new Error('Não foi possível conferir a chamada anterior. Nenhum registro foi alterado.');
    const existentes = new Set((anteriores.data || []).map(r=>r.Aluna));
    let salvos = 0;
    for (const registro of registros) {
      const campos = { Status: registro.status, Observacao: registro.observacao || '', Licao_Atual: 'Presença em Aula' };
      const resultado = existentes.has(registro.aluna)
        ? await banco.from('historico_geral').update(campos).eq('Data', data).eq('Tipo', 'Chamada').eq('Aluna', registro.aluna).select('Aluna,Status,Observacao')
        : await banco.from('historico_geral').insert({ ...campos, Data: data, Tipo: 'Chamada', Aluna: registro.aluna }).select('Aluna,Status,Observacao');
      if (resultado.error || !resultado.data?.length || resultado.data.some(r=>r.Status !== registro.status || (r.Observacao || '') !== campos.Observacao)) {
        throw new Error(`Não foi possível confirmar a chamada de ${registro.aluna}. ${salvos} de ${registros.length} registros confirmados. Recarregue e confira antes de tentar novamente.`);
      }
      salvos++;
    }
    return { data, total: salvos, justificadas: registros.filter(r=>r.status === 'Justificada').length, ausentes: registros.filter(r=>r.status === 'Ausente').length };
  }

  window.GemData = { completarFaltasAntigas, consolidarChamadas, carregarIdentidade, enviarLogoGem, perfilSecretaria, salvarPerfilSecretaria, perfilProfessora, atualizarMinhaFotoProfessora, dadosMetodos, criarMetodo, removerMetodo, dadosVisaoGeral, dadosPessoas, fotosPessoas, dadosCoordenacoesProfessoras, definirCoordenadoraProfessora, professoraEhCoordenadora, salvarPessoa, alterarMinhaSenha, alterarStatusPessoa, excluirUsuarioAcesso, enviarFotoPessoa, dadosDocumentos, enviarDocumento, removerDocumento, urlDocumento, dadosProvas, criarProva, removerProva, salvarResponsaveisAvaliacao, salvarNotaAvaliacao, removerNotaAvaliacao, liberarBoletimAvaliacao, proximasAvaliacoes, dadosMensagens, enviarMensagem, dadosAnalitico, dadosExportacaoRelatorio, salvarObjetivoPedagogico, dadosCorrecoesLicoes, dadosAjustes, contarRegistrosOrfaos, limparRegistrosOrfaos, removerRegistroHistorico, dadosAuditoriaRodizio, atualizarCorrecaoLicao, criarCorrecaoLicao, dadosLogistica, salvarModeloLogistica, alterarStatusModelo, removerModeloLogistica, autenticar, encerrarSessao, iniciarSessaoR2, restaurarSessao, listarGems, criarGem, alterarStatusGem, removerGem, gemAtivo, dadosPlataformaMaster, dadosSecretariasGems, salvarSecretariaGem, dadosSecretariaVilaVerde, salvarSecretariaVilaVerde, agendaProfessora, salvarRegistroAula, salvarRegistrosPratica, exerciciosDaAula, registrosDaAula, contextoPratica, licoesPendentesProfessora, corrigirLicaoProfessora, dadosAluna, dadosEstudoAluna, salvarEstudoDiario, excluirEstudoDiario, marcarLicaoFeita, boletimAluna, dadosRodizio, dadosFolgas, salvarFolgas, modeloParaData, horarioDoBloco, dadosChamada, salvarChamada, salvarProfessorasFixas, salvarEscala, dataBr };
  window.GemData.dadosResumoProfessora = dadosResumoProfessora;
  window.GemData.dadosImportacaoHistorico = dadosImportacaoHistorico;
  window.GemData.importarHistoricoAntigo = importarHistoricoAntigo;
  window.GemData.rodizioProximoSabado = rodizioProximoSabado;
  window.GemData.dadosBuscaAtiva = dadosBuscaAtiva;
  window.GemData.perfilAluna = perfilAluna;
  window.GemData.estadoMaterial = async ({aluna, material, concluido, instrutora, dataIso}) => {
    if (!aluna || !material || !instrutora || !dataIso) throw new Error('Informe a aluna, o material e a data da aula.');
    const banco = await obterCliente();
    if (concluido) {
      const tipos = material === 'Apostila' ? ['Casa_Apostila', 'Casa_Apostila_Prof'] : [`Casa_Metodo_${material}`];
      const consulta = await banco.from('historico_geral').select('Tipo,Status').eq('Aluna', aluna);
      if (consulta.error) throw new Error('Não foi possível conferir as tarefas pendentes.', {cause:consulta.error});
      if ((consulta.data || []).some(r => (tipos.includes(r.Tipo) || (String(r.Tipo || '').startsWith('Casa_Metodo_') && window.GemMateriais.nomeMaterial(r.Tipo.slice(12)) === material)) && !['Resolvido','Realizada','Realizada - sem pendência','Realizadas - sem pendência'].includes(r.Status))) throw new Error('Este material tem lições pendentes. Confira e salve as correções antes de concluir o método.');
    }
    const retorno = await banco.from('historico_geral').insert({Aluna:aluna, Data:dataBr(dataIso), Instrutora:instrutora, Tipo:'Material_Prática', Licao_Atual:material, Licao_Casa:'', Status:concluido?'Concluído':'Em andamento', Dificuldades:[], Observacao:concluido?'Método concluído pela professora.':'Método adicionado ou reativado pela professora.'}).select('id');
    if (retorno.error || !retorno.data?.length) throw new Error('Não foi possível confirmar a alteração do material.', {cause:retorno.error});
  };
})();
