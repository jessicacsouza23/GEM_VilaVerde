-- Corte definitivo das senhas legadas de alunas e professoras.
-- Não apaga cadastros, turmas, fotos, aulas, chamadas, notas ou históricos.
-- Execute somente após o diagnóstico 022 informar zero contas sem cobertura.

do $$
begin
  if exists (
    select 1 from public.alunas a
    where nullif(trim(coalesce(a.login, '')), '') is not null
      and not exists (
        select 1 from public.contas_acesso c
        where c.perfil = 'aluna' and c.login = lower(trim(a.login))
      )
  ) then
    raise exception 'Corte cancelado: há aluna com login sem conta segura.';
  end if;

  if exists (
    select 1 from public.professoras p
    where nullif(trim(coalesce(p.login, '')), '') is not null
      and not exists (
        select 1 from public.contas_acesso c
        where c.perfil = 'professora' and c.login = lower(trim(p.login))
      )
  ) then
    raise exception 'Corte cancelado: há professora com login sem conta segura.';
  end if;
end;
$$;

-- Somente as senhas antigas em texto são removidas. Os logins e todos os
-- demais dados continuam nas mesmas tabelas.
alter table public.alunas alter column senha drop not null;
alter table public.professoras alter column senha drop not null;
update public.alunas set senha = null where senha is not null;
update public.professoras set senha = null where senha is not null;

-- Nenhum navegador volta a executar a função que comparava senha em texto.
revoke all on function public.validar_acesso_gem_pessoas(text, text) from public, anon, authenticated;
