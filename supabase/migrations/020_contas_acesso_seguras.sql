-- Base de contas seguras sem e-mail para alunas, professoras e Secretarias.
--
-- Esta migration é segura para rodar antes da troca definitiva do login: ela
-- cria hashes bcrypt a partir das contas legadas, mas NÃO remove colunas nem
-- revoga políticas. A remoção do legado só deve ocorrer depois que todas as
-- telas estiverem usando as rotas autenticadas do servidor.
--
-- Execute uma vez em cada base pedagógica GEM. Não execute na base central da
-- plataforma, que só guarda o catálogo de unidades e as contas Master.

create extension if not exists pgcrypto;

create table if not exists public.contas_acesso (
  id uuid primary key default gen_random_uuid(),
  login text not null,
  senha_hash text not null,
  perfil text not null check (perfil in ('aluna', 'professora', 'secretaria')),
  nome text not null,
  ativo boolean not null default true,
  trocar_senha_obrigatoria boolean not null default true,
  senha_alterada_em timestamptz,
  ultimo_login_em timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint contas_acesso_login_formato check (login = lower(trim(login)) and char_length(login) between 3 and 80)
);

-- Também conclui uma execução anterior que tenha criado a tabela antes de a
-- migration terminar. `create table if not exists` não acrescenta colunas em
-- tabelas já existentes, por isso as garantimos explicitamente aqui.
alter table public.contas_acesso
  add column if not exists id uuid default gen_random_uuid(),
  add column if not exists trocar_senha_obrigatoria boolean not null default true,
  add column if not exists senha_alterada_em timestamptz,
  add column if not exists ultimo_login_em timestamptz,
  add column if not exists created_at timestamptz not null default now(),
  add column if not exists updated_at timestamptz not null default now();

update public.contas_acesso set id = gen_random_uuid() where id is null;
alter table public.contas_acesso alter column id set not null;
create unique index if not exists contas_acesso_id_unico on public.contas_acesso (id);

-- Versões parciais anteriores usaram perfis com maiúsculas. Padronizamos antes
-- da importação para que a regra e o servidor trabalhem com um único formato.
alter table public.contas_acesso
  drop constraint if exists contas_acesso_perfil_check;
update public.contas_acesso
   set perfil = lower(trim(perfil));
alter table public.contas_acesso
  add constraint contas_acesso_perfil_check
  check (perfil in ('aluna', 'professora', 'secretaria'));

create unique index if not exists contas_acesso_login_unico
  on public.contas_acesso (login);

alter table public.contas_acesso enable row level security;

-- Nenhum navegador lê, altera ou lista hashes. As futuras rotas específicas
-- do servidor usam service_role; a função de validação abaixo não é pública.
revoke all on table public.contas_acesso from anon, authenticated;

create or replace function public.validar_conta_acesso(p_login text, p_senha text)
returns table (perfil text, nome text, trocar_senha_obrigatoria boolean)
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  return query
    select c.perfil, c.nome, c.trocar_senha_obrigatoria
    from public.contas_acesso c
    where c.login = lower(trim(coalesce(p_login, '')))
      and c.ativo = true
      and c.senha_hash = extensions.crypt(coalesce(p_senha, ''), c.senha_hash)
    limit 1;

  if found then
    update public.contas_acesso
       set ultimo_login_em = now(), updated_at = now()
     where login = lower(trim(coalesce(p_login, '')));
  end if;
end;
$$;

revoke all on function public.validar_conta_acesso(text, text) from public, anon, authenticated;
grant execute on function public.validar_conta_acesso(text, text) to service_role;

-- Escrita exclusiva pelo servidor: a Secretaria informa os mesmos campos que
-- já usava no cadastro, mas o navegador nunca recebe nem grava senha_hash.
create or replace function public.salvar_conta_acesso(
  p_perfil text,
  p_nome text,
  p_nome_anterior text,
  p_login text,
  p_senha text default null,
  p_ativo boolean default true
)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_id uuid;
  v_login text := lower(trim(coalesce(p_login, '')));
  v_nome text := trim(coalesce(p_nome, ''));
  v_nome_anterior text := trim(coalesce(p_nome_anterior, ''));
begin
  if p_perfil not in ('aluna', 'professora') or v_nome = '' or char_length(v_login) not between 3 and 80 then
    raise exception 'Dados da conta inválidos.' using errcode = '22023';
  end if;

  select id into v_id
    from public.contas_acesso
   where perfil = p_perfil
     and nome in (v_nome, nullif(v_nome_anterior, ''))
   order by case when nome = v_nome_anterior then 0 else 1 end
   limit 1;

  if v_id is null then
    if char_length(coalesce(p_senha, '')) < 6 then
      raise exception 'Informe uma senha inicial com pelo menos 6 caracteres.' using errcode = '22023';
    end if;
    insert into public.contas_acesso (login, senha_hash, perfil, nome, ativo, trocar_senha_obrigatoria)
    values (v_login, extensions.crypt(p_senha, extensions.gen_salt('bf')), p_perfil, v_nome, coalesce(p_ativo, true), true);
  else
    if exists (select 1 from public.contas_acesso where login = v_login and id <> v_id) then
      raise exception 'Este usuário já pertence a outra pessoa.' using errcode = '23505';
    end if;
    update public.contas_acesso
       set login = v_login,
           nome = v_nome,
           ativo = coalesce(p_ativo, true),
           senha_hash = case when nullif(p_senha, '') is null then senha_hash else extensions.crypt(p_senha, extensions.gen_salt('bf')) end,
           trocar_senha_obrigatoria = case when nullif(p_senha, '') is null then trocar_senha_obrigatoria else true end,
           updated_at = now()
     where id = v_id;
  end if;
end;
$$;

revoke all on function public.salvar_conta_acesso(text, text, text, text, text, boolean) from public, anon, authenticated;
grant execute on function public.salvar_conta_acesso(text, text, text, text, text, boolean) to service_role;

create or replace function public.alterar_minha_senha_conta_acesso(
  p_perfil text,
  p_nome text,
  p_senha_atual text,
  p_senha_nova text
)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_id uuid;
  v_hash text;
begin
  if p_perfil not in ('aluna', 'professora') or trim(coalesce(p_nome, '')) = '' then
    raise exception 'Conta inválida.' using errcode = '22023';
  end if;
  if char_length(coalesce(p_senha_nova, '')) < 6 then
    raise exception 'A nova senha deve ter pelo menos 6 caracteres.' using errcode = '22023';
  end if;
  select id, senha_hash into v_id, v_hash
    from public.contas_acesso
   where perfil = p_perfil and nome = trim(p_nome) and ativo = true
   limit 1;
  if v_id is null or v_hash <> extensions.crypt(coalesce(p_senha_atual, ''), v_hash) then
    raise exception 'A senha atual não confere.' using errcode = '28000';
  end if;
  update public.contas_acesso
     set senha_hash = extensions.crypt(p_senha_nova, extensions.gen_salt('bf')),
         trocar_senha_obrigatoria = false,
         senha_alterada_em = now(),
         updated_at = now()
   where id = v_id;
end;
$$;

revoke all on function public.alterar_minha_senha_conta_acesso(text, text, text, text) from public, anon, authenticated;
grant execute on function public.alterar_minha_senha_conta_acesso(text, text, text, text) to service_role;

create or replace function public.alterar_status_conta_acesso(p_perfil text, p_nome text, p_ativo boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.contas_acesso
     set ativo = coalesce(p_ativo, true), updated_at = now()
   where perfil = p_perfil and nome = trim(coalesce(p_nome, ''));
  if not found then raise exception 'Conta de acesso não encontrada.' using errcode = 'P0002'; end if;
end;
$$;

revoke all on function public.alterar_status_conta_acesso(text, text, boolean) from public, anon, authenticated;
grant execute on function public.alterar_status_conta_acesso(text, text, boolean) to service_role;

create or replace function public.excluir_conta_acesso(p_perfil text, p_nome text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  delete from public.contas_acesso
   where perfil = p_perfil and nome = trim(coalesce(p_nome, ''));
end;
$$;

revoke all on function public.excluir_conta_acesso(text, text) from public, anon, authenticated;
grant execute on function public.excluir_conta_acesso(text, text) to service_role;

-- Importação inicial sem guardar novamente a senha em texto. Não usamos nomes
-- como identificador: o login existente continua sendo a referência da conta.
do $$
declare
  v_login_repetido text;
begin
  -- Um mesmo usuário em dois perfis seria ambíguo. Interrompemos em vez de
  -- criar uma conta para o perfil errado; a Secretaria deve renomear um deles
  -- e executar novamente a migration.
  if to_regclass('public.alunas') is not null and to_regclass('public.professoras') is not null then
    select lower(trim(a.login)) into v_login_repetido
      from public.alunas a
      join public.professoras p on lower(trim(a.login)) = lower(trim(p.login))
     where nullif(trim(coalesce(a.login, '')), '') is not null
     limit 1;
    if v_login_repetido is not null then
      raise exception 'Há um usuário repetido em alunas e professoras: "%". Altere um dos logins antes de migrar.', v_login_repetido;
    end if;
  end if;

  if to_regclass('public.alunas') is not null then
    insert into public.contas_acesso (login, senha_hash, perfil, nome, ativo, trocar_senha_obrigatoria)
    select lower(trim(a.login)), extensions.crypt(a.senha, extensions.gen_salt('bf')), 'aluna', a.nome, coalesce(a.ativo, true), false
      from public.alunas a
     where nullif(trim(coalesce(a.login, '')), '') is not null
       and nullif(a.senha, '') is not null
    on conflict (login) do nothing;
  end if;

  if to_regclass('public.professoras') is not null then
    insert into public.contas_acesso (login, senha_hash, perfil, nome, ativo, trocar_senha_obrigatoria)
    select lower(trim(p.login)), extensions.crypt(p.senha, extensions.gen_salt('bf')), 'professora', p.nome, coalesce(p.ativo, true), false
      from public.professoras p
     where nullif(trim(coalesce(p.login, '')), '') is not null
       and nullif(p.senha, '') is not null
    on conflict (login) do nothing;
  end if;
end;
$$;

comment on table public.contas_acesso is
  'Contas sem e-mail com hash bcrypt. Acesso exclusivo por rotas do servidor; não expor via REST público.';
