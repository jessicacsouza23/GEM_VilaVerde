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

create or replace function public.redefinir_senha_secretaria_vila_verde_servidor(
  p_id uuid,
  p_senha text
)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  if p_id is null or char_length(coalesce(p_senha, '')) < 6 then
    raise exception 'Informe uma nova senha com pelo menos 6 caracteres.' using errcode = '22023';
  end if;
  update public.contas_acesso
     set senha_hash = extensions.crypt(p_senha, extensions.gen_salt('bf')),
         trocar_senha_obrigatoria = true,
         senha_alterada_em = null,
         updated_at = now()
   where id = p_id and perfil = 'secretaria';
  if not found then
    raise exception 'Conta segura da Secretaria não encontrada.' using errcode = 'P0002';
  end if;
end;
$$;

revoke all on function public.alterar_minha_senha_conta_acesso(text, text, text, text) from public, anon, authenticated;
grant execute on function public.alterar_minha_senha_conta_acesso(text, text, text, text) to service_role;

revoke all on function public.redefinir_senha_secretaria_vila_verde_servidor(uuid, text) from public, anon, authenticated;
grant execute on function public.redefinir_senha_secretaria_vila_verde_servidor(uuid, text) to service_role;
