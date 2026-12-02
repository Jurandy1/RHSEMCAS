-- Folha de Ponto › Hora Extra
-- Servidores que saem com a coluna "Hora Extra" no fim da grade da folha de ponto.
-- Quem não está aqui sai com a folha normal (sem a coluna).
-- Execute no SQL Editor do Supabase. Pode rodar de novo sem problema.

CREATE TABLE IF NOT EXISTS public.folha_ponto_hora_extra (
  funcionario_id  bigint PRIMARY KEY,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  updated_by      uuid DEFAULT auth.uid()
);

COMMENT ON TABLE public.folha_ponto_hora_extra IS 'Folha de ponto: servidores que saem com a coluna de hora extra';

ALTER TABLE public.folha_ponto_hora_extra ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "fp_hora_extra_select" ON public.folha_ponto_hora_extra;
DROP POLICY IF EXISTS "fp_hora_extra_write"  ON public.folha_ponto_hora_extra;

CREATE POLICY "fp_hora_extra_select" ON public.folha_ponto_hora_extra
  FOR SELECT TO authenticated USING (true);

CREATE POLICY "fp_hora_extra_write" ON public.folha_ponto_hora_extra
  FOR ALL TO authenticated USING (true) WITH CHECK (true);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.folha_ponto_hora_extra TO authenticated;
