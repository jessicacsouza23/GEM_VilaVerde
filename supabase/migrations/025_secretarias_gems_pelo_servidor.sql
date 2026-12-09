-- Cadastro de Secretarias pela sessão Master segura da Vercel.
-- Execute somente na base principal da plataforma, após a migration 011.
-- A função não é acessível pelo navegador: somente a service_role do servidor
-- pode chamá-la depois de validar que a sessão pertence a uma conta Master.

create or replace function public.salvar_secretaria_gem_servidor(
  p_id uuid,
  p_gem_id uuid,
  p_nome text,
  p_login text,
  p_senha text default '',
  p_ativo boolean default true
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_nome text := trim(coalesce(p_nome, ''));
  v_login text := lower(trim(coalesce(p_login, '')));
begin
  if p_gem_id is null or v_nome = '' or v_login = '' then
    raise exception 'Informe GEM, nome e usuário da Secretaria.';
  end if;
  if p_id is null then
    if length(coalesce(p_senha, '')) < 6 then
      raise exception 'A senha inicial deve ter pelo menos 6 caracteres.';
    end if;
    insert into public.gem_secretarias (gem_id, nome, login, senha_hash, ativo)
    values (p_gem_id, v_nome, v_login, extensions.crypt(p_senha, extensions.gen_salt('bf')), coalesce(p_ativo, true));
  else
    update public.gem_secretarias
    set gem_id = p_gem_id,
        nome = v_nome,
        login = v_login,
        ativo = coalesce(p_ativo, true),
        senha_hash = case when coalesce(p_senha, '') = '' then senha_hash else extensions.crypt(p_senha, extensions.gen_salt('bf')) end,
        updated_at = now()
    where id = p_id;
    if not found then raise exception 'Secretaria não encontrada.'; end if;
  end if;
end;
$$;

revoke all on function public.salvar_secretaria_gem_servidor(uuid, uuid, text, text, text, boolean) from public, anon, authenticated;
grant execute on function public.salvar_secretaria_gem_servidor(uuid, uuid, text, text, text, boolean) to service_role;
