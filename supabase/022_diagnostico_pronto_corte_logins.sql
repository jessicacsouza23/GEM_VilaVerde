-- Diagnóstico SOMENTE LEITURA antes de desativar o login legado.
-- Execute depois da migration 020. Não retorna senhas, hashes ou nomes.

select 'Alunas com login sem conta segura' as verificacao, count(*)::text as quantidade
from public.alunas a
where nullif(trim(coalesce(a.login, '')), '') is not null
  and not exists (
    select 1 from public.contas_acesso c
    where c.perfil = 'aluna' and c.login = lower(trim(a.login))
  )
union all
select 'Professoras com login sem conta segura', count(*)::text
from public.professoras p
where nullif(trim(coalesce(p.login, '')), '') is not null
  and not exists (
    select 1 from public.contas_acesso c
    where c.perfil = 'professora' and c.login = lower(trim(p.login))
  )
union all
select 'Contas seguras sem pessoa correspondente', count(*)::text
from public.contas_acesso c
where (c.perfil = 'aluna' and not exists (select 1 from public.alunas a where a.nome = c.nome))
   or (c.perfil = 'professora' and not exists (select 1 from public.professoras p where p.nome = c.nome))
union all
select 'Senhas legadas ainda presentes em alunas', count(*)::text
from public.alunas where nullif(senha, '') is not null
union all
select 'Senhas legadas ainda presentes em professoras', count(*)::text
from public.professoras where nullif(senha, '') is not null
union all
select 'Contas seguras ativas', count(*)::text
from public.contas_acesso where ativo = true;
