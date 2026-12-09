-- Impede que senhas em texto voltem a ser gravadas nas tabelas legadas.
-- Execute somente depois da 023, que limpa os valores existentes.
-- Não altera registros pedagógicos, cadastros, turmas ou históricos.

alter table public.alunas
  drop constraint if exists alunas_senha_vazia,
  add constraint alunas_senha_vazia check (senha is null);

alter table public.professoras
  drop constraint if exists professoras_senha_vazia,
  add constraint professoras_senha_vazia check (senha is null);
