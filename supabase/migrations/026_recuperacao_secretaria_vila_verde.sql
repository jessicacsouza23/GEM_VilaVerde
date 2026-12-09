-- Recuperação segura da conta já existente da Secretaria do Vila Verde.
-- Não cria outra Secretaria e não altera pessoas, fotos, turmas ou registros.
-- Somente a service_role da Vercel pode chamar a redefinição abaixo, depois
-- de a rota confirmar que a sessão é da conta Master.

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
  if p_perfil not in ('aluna', 'professora', 'secretaria') or trim(coalesce(p_nome, '')) = '' then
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

create or replace function public.salvar_secretaria_vila_verde_servidor(
  p_id uuid,
  p_nome text,
  p_login text,
  p_senha text default '',
  p_ativo boolean default true
)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  if p_id is null or trim(coalesce(p_nome, '')) = '' or char_length(lower(trim(coalesce(p_login, '')))) not between 3 and 80 then
    raise exception 'Informe nome e um usuário entre 3 e 80 caracteres.' using errcode = '22023';
  end if;
  if p_senha <> '' and char_length(p_senha) < 6 then
    raise exception 'A nova senha deve ter pelo menos 6 caracteres.' using errcode = '22023';
  end if;
  if exists (select 1 from public.contas_acesso where login = lower(trim(p_login)) and id <> p_id) then
    raise exception 'Este usuário já pertence a outra pessoa.' using errcode = '23505';
  end if;
  update public.contas_acesso
     set nome = trim(p_nome),
         login = lower(trim(p_login)),
         ativo = coalesce(p_ativo, true),
         senha_hash = case when p_senha = '' then senha_hash else extensions.crypt(p_senha, extensions.gen_salt('bf')) end,
         trocar_senha_obrigatoria = case when p_senha = '' then trocar_senha_obrigatoria else true end,
         senha_alterada_em = case when p_senha = '' then senha_alterada_em else null end,
         updated_at = now()
   where id = p_id and perfil = 'secretaria';
  if not found then
    raise exception 'Conta segura da Secretaria não encontrada.' using errcode = 'P0002';
  end if;
end;
$$;

revoke all on function public.alterar_minha_senha_conta_acesso(text, text, text, text) from public, anon, authenticated;
grant execute on function public.alterar_minha_senha_conta_acesso(text, text, text, text) to service_role;

revoke all on function public.salvar_secretaria_vila_verde_servidor(uuid, text, text, text, boolean) from public, anon, authenticated;
grant execute on function public.salvar_secretaria_vila_verde_servidor(uuid, text, text, text, boolean) to service_role;
