-- Cedidos/Recebidos: período completo da movimentação.
-- Execute uma vez no SQL Editor do Supabase antes de publicar a interface.

BEGIN;

ALTER TABLE public.funcionario_cedencias
  ADD COLUMN IF NOT EXISTS data_fim date;

ALTER TABLE public.funcionario_cedencias
  DROP CONSTRAINT IF EXISTS funcionario_cedencias_periodo_valido;

ALTER TABLE public.funcionario_cedencias
  ADD CONSTRAINT funcionario_cedencias_periodo_valido
  CHECK (data_fim IS NULL OR data_inicio IS NULL OR data_fim >= data_inicio);

COMMENT ON COLUMN public.funcionario_cedencias.data_inicio
  IS 'Primeiro dia da cessão ou do recebimento.';

COMMENT ON COLUMN public.funcionario_cedencias.data_fim
  IS 'Último dia da cessão ou do recebimento; nulo enquanto estiver em aberto.';

-- A nova view preserva a antiga e retira automaticamente do quadro atual
-- os períodos que ainda não começaram ou já terminaram.
CREATE OR REPLACE VIEW public.v_cedencias_periodos_atuais
WITH (security_invoker = true) AS
SELECT
  c.id,
  c.funcionario_id,
  f.matricula,
  f.nome,
  c.tipo,
  c.orgao_destino_origem,
  c.observacao,
  atual.lotacao_nome,
  atual.vinculo,
  c.data_inicio,
  c.created_at,
  c.data_fim,
  c.ativo
FROM public.funcionario_cedencias c
JOIN public.funcionarios f
  ON f.id = c.funcionario_id
LEFT JOIN public.v_funcionarios_atual atual
  ON atual.funcionario_id = c.funcionario_id
WHERE COALESCE(c.ativo, true) = true
  AND (c.data_inicio IS NULL OR c.data_inicio <= CURRENT_DATE)
  AND (c.data_fim IS NULL OR c.data_fim >= CURRENT_DATE);

CREATE OR REPLACE VIEW public.v_cedencias_periodos_kpis
WITH (security_invoker = true) AS
SELECT
  COUNT(*)::bigint AS total_registros,
  COUNT(*) FILTER (WHERE tipo = 'CEDIDO')::bigint AS total_cedidos,
  COUNT(*) FILTER (WHERE tipo = 'RECEBIDO')::bigint AS total_recebidos
FROM public.v_cedencias_periodos_atuais;

GRANT SELECT ON public.v_cedencias_periodos_atuais TO authenticated;
GRANT SELECT ON public.v_cedencias_periodos_kpis TO authenticated;

COMMIT;
