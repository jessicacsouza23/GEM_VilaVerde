-- Execute somente nas bases que já executaram a 020 antes deste ajuste.
-- Contas importadas do cadastro antigo seguem ativas sem exigir troca imediata.
-- Novos cadastros continuam marcados para trocar a senha no primeiro acesso.
update public.contas_acesso
   set trocar_senha_obrigatoria = false,
       updated_at = now()
 where trocar_senha_obrigatoria = true
   and senha_alterada_em is null;
