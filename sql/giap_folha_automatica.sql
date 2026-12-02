-- Folha do GIAP sob demanda no Supabase (substitui o robô externo).
-- Rode no SQL Editor do Supabase DEPOIS de publicar a Edge Function giap-folha-auto.
-- Pode rodar de novo sem problema.
--
-- Como funciona (sem agendamento — plano gratuito):
--   • Em Remunerações, "Verificar folha nova" confere se o portal já tem o mês
--     seguinte ao último completo; se tiver, abre a competência e começa a puxar.
--   • "Puxar este mês" abre um mês específico (ou repete só quem faltou).
--   • A página chama a função lote a lote (~2 min cada) enquanto estiver aberta.

-- ─── Controle por competência ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.giap_folha_controle (
  competencia      INTEGER PRIMARY KEY CHECK (competencia BETWEEN 200001 AND 209912),
  status           TEXT NOT NULL DEFAULT 'puxando' CHECK (status IN ('puxando', 'aguardando', 'concluida')),
  origem           TEXT NOT NULL DEFAULT 'automatica' CHECK (origem IN ('automatica', 'manual')),
  passada          INTEGER NOT NULL DEFAULT 1,
  total_servidores INTEGER,
  na_folha         INTEGER,
  faltando         INTEGER,
  consultas        INTEGER NOT NULL DEFAULT 0,
  ultimo_erro      TEXT,
  detectada_em     TIMESTAMPTZ NOT NULL DEFAULT now(),
  atualizado_em    TIMESTAMPTZ NOT NULL DEFAULT now(),
  proxima_em       TIMESTAMPTZ,
  concluida_em     TIMESTAMPTZ
);

-- Quem já foi consultado em cada passada (evita repetir a mesma pessoa no mesmo dia).
CREATE TABLE IF NOT EXISTS public.giap_folha_tentativas (
  competencia    INTEGER NOT NULL,
  funcionario_id BIGINT  NOT NULL,
  passada        INTEGER NOT NULL DEFAULT 1,
  encontrado     BOOLEAN NOT NULL DEFAULT false,
  tentado_em     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (competencia, funcionario_id)
);

CREATE TABLE IF NOT EXISTS public.giap_folha_controle_log (
  id          BIGSERIAL PRIMARY KEY,
  competencia INTEGER,
  evento      TEXT NOT NULL,
  detalhes    JSONB NOT NULL DEFAULT '{}'::jsonb,
  criado_em   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS giap_folha_controle_log_criado_idx ON public.giap_folha_controle_log (criado_em DESC);

-- Leitura para a tela (usuários logados); escrita só pela Edge Function (service role).
ALTER TABLE public.giap_folha_controle     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.giap_folha_tentativas   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.giap_folha_controle_log ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS giap_folha_controle_ler ON public.giap_folha_controle;
CREATE POLICY giap_folha_controle_ler ON public.giap_folha_controle FOR SELECT TO authenticated USING (true);
DROP POLICY IF EXISTS giap_folha_controle_log_ler ON public.giap_folha_controle_log;
CREATE POLICY giap_folha_controle_log_ler ON public.giap_folha_controle_log FOR SELECT TO authenticated USING (true);
REVOKE ALL ON public.giap_folha_tentativas FROM anon, authenticated;

-- ─── Trava: uma execução por vez ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.giap_folha_trava (
  id  INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  ate TIMESTAMPTZ NOT NULL DEFAULT '-infinity'
);
INSERT INTO public.giap_folha_trava (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
ALTER TABLE public.giap_folha_trava ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.giap_folha_trava FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.giap_folha_pegar_trava(p_segundos INTEGER DEFAULT 140)
RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  WITH t AS (
    UPDATE public.giap_folha_trava
       SET ate = now() + make_interval(secs => p_segundos)
     WHERE id = 1 AND ate < now()
    RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM t);
$$;

CREATE OR REPLACE FUNCTION public.giap_folha_soltar_trava()
RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  UPDATE public.giap_folha_trava SET ate = '-infinity' WHERE id = 1;
$$;

REVOKE ALL ON FUNCTION public.giap_folha_pegar_trava(INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.giap_folha_soltar_trava() FROM PUBLIC, anon, authenticated;

-- ─── Sem agendamento ─────────────────────────────────────────────────────────
-- A busca é manual (plano gratuito do Supabase): só roda quando a coordenação
-- clica em Remunerações > "Puxar folha do GIAP". Este bloco desliga o
-- agendamento caso uma versão antiga deste script tenha criado.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'giap-folha-auto';
  END IF;
END $$;
DROP FUNCTION IF EXISTS public.giap_folha_disparar();

-- Conferência: não deve listar nada
-- SELECT jobid, jobname FROM cron.job WHERE jobname = 'giap-folha-auto';
