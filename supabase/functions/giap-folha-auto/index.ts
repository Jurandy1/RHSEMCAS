// Folha GIAP sob demanda — roda no Supabase, só quando a coordenação clica
// (sem agendamento: o plano gratuito do Supabase não comporta busca contínua).
//
// • {detectar: true}: confere se o portal já tem a folha do mês seguinte ao
//   último completo; se tiver, abre a competência em giap_folha_controle.
// • {competencia: AAAAMM}: abre (ou reabre, numa nova passada só com quem
//   faltou) uma competência específica.
// • Toda chamada processa um lote (~2 min) das competências abertas; a tela
//   chama de novo enquanto houver mês "puxando".
//
// Só HTTP: a página APEX "Dados Abertos" (sem captcha) é reproduzida com as
// mesmas chamadas AJAX do navegador (cookie + p_instance + salt + protected).
import { createClient } from 'jsr:@supabase/supabase-js@2'

const PORTAL = 'https://saoluis.sisvetor.com.br/ords/saoluis/'
const ORGAO_SEMCAS = '9'
const MIN_FOLHA_COMPLETA = 300 // competência com menos que isso ainda está carregando
const MIN_PROVA_FOLHA_NOVA = 5 // linhas SEMCAS que confirmam folha nova no portal
const CONCORRENCIA = 5
const ORCAMENTO_MS = 110_000 // Edge Function free: 150 s de parede

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-giap-cron',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8' },
  })

const normalizarNome = (s: unknown) =>
  String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase()
    .replace(/[^A-Z0-9\s]/g, '').replace(/\s+/g, ' ').trim()
const matKey = (v: unknown) => String(v ?? '').replace(/\D/g, '').replace(/^0+/, '')
const compSeguinte = (c: number) => (c % 100 === 12 ? (Math.floor(c / 100) + 1) * 100 + 1 : c + 1)
const compAnterior = (c: number) => (c % 100 === 1 ? (Math.floor(c / 100) - 1) * 100 + 12 : c - 1)

function dataBr(v: unknown): string | null {
  const s = String(v ?? '').trim()
  let m = s.match(/^(\d{2})[-/](\d{2})[-/](\d{4})$/)
  if (m) return `${m[3]}-${m[2]}-${m[1]}`
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/)
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null
}

// ─── Portal APEX ──────────────────────────────────────────────────────────────
type Sessao = { cookie: string; inst: string; salt: string; prot: string; ajaxId: string }

async function abrirSessao(): Promise<Sessao> {
  const r = await fetch(PORTAL + 'f?p=1618:6', { redirect: 'follow' })
  const cookie = (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ')
  const html = await r.text()
  const attr = (id: string) =>
    html.match(new RegExp(`value="([^"]*)" id="${id}"`))?.[1] ??
    html.match(new RegExp(`id="${id}" value="([^"]*)"`))?.[1] ?? ''
  const desesc = (s: string) =>
    s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/&amp;/g, '&')
  const inst = html.match(/name="p_instance" value="(\d+)"/)?.[1] || ''
  const i = html.indexOf('"triggeringElement":"P6_EXECUTA_REMUNERACAO"')
  const ajaxId = (html.slice(i, i + 5000)
    .match(/"ajaxIdentifier":"([^"]+)","javascriptFunction":apex\.da\.executePlSqlCode/)?.[1] || '')
    .replace(/\\u002F/g, '/')
  if (!cookie || !inst || !ajaxId || i < 0) throw new Error('Portal GIAP mudou: não achei a sessão ou a consulta de remuneração.')
  return { cookie, inst, salt: attr('pSalt'), prot: desesc(attr('pPageItemsProtected')), ajaxId }
}

async function consultarPortal(s: Sessao, competencia: number, nome: string, orgao = ORGAO_SEMCAS): Promise<any[]> {
  const itens: [string, string][] = [
    ['P6_COMPETENCIA', String(competencia)],
    ['P6_CODIGO_INSTITUICAO_1', '1'],
    ['P6_CODIGO_ORGAO_1', orgao],
    ['P6_NOME_SERVIDOR', nome],
    ['P6_QUANTIDADE', '100'],
    ['P6_EXECUTA_REMUNERACAO', '1'],
  ]
  const body = new URLSearchParams({
    p_flow_id: '1618', p_flow_step_id: '6', p_instance: s.inst, p_debug: '',
    p_request: 'PLUGIN=' + s.ajaxId,
    p_json: JSON.stringify({
      pageItems: { itemsToSubmit: itens.map(([n, v]) => ({ n, v })), protected: s.prot, rowVersion: '', formRegionChecksums: [] },
      salt: s.salt,
    }),
  })
  const r = await fetch(`${PORTAL}wwv_flow.ajax?p_context=1618:6:${s.inst}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
      Cookie: s.cookie,
      Referer: PORTAL + 'f?p=1618:6',
    },
    body,
  })
  const txt = await r.text()
  let j: any
  try { j = JSON.parse(txt) } catch { throw new Error(`Portal respondeu HTTP ${r.status} sem JSON`) }
  if (j.error) throw new Error(String(j.error).slice(0, 200))
  const valor = (j.item || []).find((x: any) => x.id === 'P6_RESULTADO_REMUNERACAO')?.value || ''
  if (!valor.trim()) return []
  try {
    const d = JSON.parse(valor.replace(/^Resultado\s*/i, '').trim())
    const lista = Array.isArray(d) ? d : (d.items || d.dados || d.data || [])
    return Array.isArray(lista) ? lista : []
  } catch {
    return [] // mensagem de "nenhum registro"
  }
}

function paraFolha(item: any) {
  return {
    competencia: Number(item.competencia),
    codigo_instituicao: Number(item.codigo_instituicao ?? 1),
    codigo_orgao: item.codigo_orgao != null ? String(item.codigo_orgao) : null,
    lotacao: item.lotacao || null,
    matricula: item.matricula != null ? String(item.matricula) : null,
    cpf: String(item.cpf || '').replace(/\D/g, '') || null,
    funcionario: item.funcionario || null,
    funcionario_norm: normalizarNome(item.funcionario) || null,
    cargo_origem: item.cargoorigem || null,
    cargo_comissionado: item.cargocomissionado || null,
    horas_semanais: item.horassemanais ?? null,
    vencimento_base: item.vencimentobase ?? null,
    proventos: item.proventos ?? null,
    descontos: item.descontos ?? null,
    liquido: item.liquido ?? null,
    admissao: dataBr(item.admissao),
    demissao: dataBr(item.demissao),
    raw_json: { ...item, origem: 'giap_folha_auto' },
    fetched_at: new Date().toISOString(),
  }
}

// ─── Banco ────────────────────────────────────────────────────────────────────
async function selectTudo(fn: (from: number, to: number) => any): Promise<any[]> {
  const out: any[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await fn(from, from + 999)
    if (error) throw error
    out.push(...(data || []))
    if (!data || data.length < 1000) break
  }
  return out
}

const catNorm = (c: unknown) => normalizarNome(String(c ?? '').replace(/[/\-_]/g, ' '))

/** Ativos com lotação, exceto terceirizado, PROCAD e estágio (não estão na folha da Prefeitura). */
async function servidoresElegiveis(admin: any) {
  const [lots, vinculos, funcs] = await Promise.all([
    selectTudo((a, b) => admin.from('funcionario_lotacao').select('funcionario_id, vinculo_id, data_fim')
      .eq('ativo', true).order('id').range(a, b)),
    admin.from('vinculos').select('id, categoria').then((r: any) => { if (r.error) throw r.error; return r.data || [] }),
    selectTudo((a, b) => admin.from('funcionarios').select('id, nome, matricula').eq('ativo', true).order('id').range(a, b)),
  ])
  const cat = new Map(vinculos.map((v: any) => [v.id, catNorm(v.categoria)]))
  const ids = new Set<number>()
  for (const l of lots) {
    if (l.data_fim) continue
    const c = String(cat.get(l.vinculo_id) || '')
    if (!c || /TERCEIRIZ|PROCAD|ESTAGI/.test(c)) continue
    ids.add(l.funcionario_id)
  }
  return funcs.filter((f: any) => ids.has(f.id) && normalizarNome(f.nome))
}

async function contarFolha(admin: any, competencia: number) {
  const { count } = await admin.from('folha_pmsl').select('id', { count: 'exact', head: true })
    .eq('competencia', competencia).eq('codigo_orgao', ORGAO_SEMCAS)
  return count || 0
}

async function gravarFolha(admin: any, linhas: any[]) {
  const mapa = new Map<string, any>()
  for (const l of linhas) if (l.matricula) mapa.set(`${l.competencia}|${l.matricula}|${l.codigo_instituicao}`, l)
  const regs = [...mapa.values()]
  for (let i = 0; i < regs.length; i += 300) {
    const { error } = await admin.from('folha_pmsl')
      .upsert(regs.slice(i, i + 300), { onConflict: 'competencia,matricula,codigo_instituicao' })
    if (error) throw error
  }
  return regs.length
}

// ─── 1. Detectar folha nova ───────────────────────────────────────────────────
async function detectarFolhaNova(admin: any, sessao: Sessao) {
  // Última competência completa entre os últimos 8 meses.
  const hoje = new Date()
  let c = hoje.getFullYear() * 100 + hoje.getMonth() + 1
  let ultimaCompleta = 0
  for (let i = 0; i < 8; i++, c = compAnterior(c)) {
    if ((await contarFolha(admin, c)) >= MIN_FOLHA_COMPLETA) { ultimaCompleta = c; break }
  }
  const { data: abertas } = await admin.from('giap_folha_controle').select('competencia').order('competencia', { ascending: false }).limit(1)
  const maiorConhecida = Math.max(ultimaCompleta, Number(abertas?.[0]?.competencia || 0))
  if (!maiorConhecida) return { verificada: null, nova: false, motivo: 'sem competência de referência' }

  const candidata = compSeguinte(maiorConhecida)
  if (candidata > hoje.getFullYear() * 100 + hoje.getMonth() + 1) {
    return { verificada: candidata, nova: false, motivo: 'competência ainda não começou' }
  }
  const amostra = (await consultarPortal(sessao, candidata, '')).filter((x) => String(x.codigo_orgao) === ORGAO_SEMCAS)
  if (amostra.length < MIN_PROVA_FOLHA_NOVA) {
    await admin.from('giap_folha_controle_log').insert({ competencia: candidata, evento: 'verificada_sem_folha', detalhes: { linhas: amostra.length } })
    return { verificada: candidata, nova: false, linhas: amostra.length }
  }
  await gravarFolha(admin, amostra.map(paraFolha))
  await admin.from('giap_folha_controle').upsert({ competencia: candidata, status: 'puxando', origem: 'automatica', passada: 1 }, { onConflict: 'competencia', ignoreDuplicates: true })
  await admin.from('giap_folha_controle_log').insert({ competencia: candidata, evento: 'folha_nova_detectada', detalhes: { linhas: amostra.length } })
  return { verificada: candidata, nova: true, linhas: amostra.length }
}

// ─── 2. Puxar lote de uma competência ────────────────────────────────────────
async function puxarLote(admin: any, ctrl: any, inicio: number) {
  const competencia = Number(ctrl.competencia)
  const passada = Number(ctrl.passada || 1)
  const [servidores, folha, tentativas] = await Promise.all([
    servidoresElegiveis(admin),
    selectTudo((a, b) => admin.from('folha_pmsl').select('matricula, funcionario_norm').eq('competencia', competencia).order('id').range(a, b)),
    selectTudo((a, b) => admin.from('giap_folha_tentativas').select('funcionario_id, passada')
      .eq('competencia', competencia).order('funcionario_id').range(a, b)),
  ])
  const mats = new Set(folha.map((r: any) => matKey(r.matricula)).filter(Boolean))
  const nomes = new Set(folha.map((r: any) => r.funcionario_norm).filter(Boolean))
  const jaTentou = new Map(tentativas.map((t: any) => [t.funcionario_id, Number(t.passada)]))
  const naFolha = (f: any) => (matKey(f.matricula) && mats.has(matKey(f.matricula))) || nomes.has(normalizarNome(f.nome))

  const faltando = servidores.filter((f: any) => !naFolha(f))
  const fila = faltando.filter((f: any) => (jaTentou.get(f.id) || 0) < passada)
    // sem matrícula por último: são os que mais falham
    .sort((a: any, b: any) => (matKey(b.matricula) ? 1 : 0) - (matKey(a.matricula) ? 1 : 0))

  let consultas = 0, achados = 0, gravadas = 0, erros = 0
  const sessoes = await Promise.all(Array.from({ length: CONCORRENCIA }, () => abrirSessao()))
  let idx = 0
  const tentativasOk: any[] = []

  async function worker(s: Sessao) {
    while (idx < fila.length && Date.now() - inicio < ORCAMENTO_MS) {
      const f = fila[idx++]
      const nome = normalizarNome(f.nome)
      const mat = matKey(f.matricula)
      const casa = (x: any) => (mat && matKey(x.matricula) === mat) || normalizarNome(x.funcionario) === nome
      let encontrado = false
      try {
        // 1) nome completo na SEMCAS  2) primeiro + último nome na SEMCAS
        // 3) nome completo em qualquer órgão (cedidos), só aceitando a mesma matrícula
        const partes = nome.split(' ')
        const tentativasBusca: [string, string][] = [[nome, ORGAO_SEMCAS]]
        if (partes.length > 2) tentativasBusca.push([`${partes[0]} ${partes[partes.length - 1]}`, ORGAO_SEMCAS])
        if (mat) tentativasBusca.push([nome, ''])
        for (const [termo, org] of tentativasBusca) {
          const lista = await consultarPortal(s, competencia, termo, org)
          consultas++
          const semcas = lista.filter((x) => String(x.codigo_orgao) === ORGAO_SEMCAS || (mat && matKey(x.matricula) === mat))
          if (semcas.length) gravadas += await gravarFolha(admin, semcas.map(paraFolha))
          for (const x of semcas) { mats.add(matKey(x.matricula)); nomes.add(normalizarNome(x.funcionario)) }
          if (semcas.some(casa)) { encontrado = true; break }
        }
      } catch (e) {
        erros++
        console.warn('[giap-folha-auto]', f.id, e instanceof Error ? e.message : e)
        continue // não marca tentativa: tenta de novo na próxima execução
      }
      if (encontrado) achados++
      tentativasOk.push({ competencia, funcionario_id: f.id, passada, encontrado, tentado_em: new Date().toISOString() })
    }
  }
  await Promise.all(sessoes.map(worker))

  for (let i = 0; i < tentativasOk.length; i += 300) {
    const { error } = await admin.from('giap_folha_tentativas')
      .upsert(tentativasOk.slice(i, i + 300), { onConflict: 'competencia,funcionario_id' })
    if (error) throw error
  }

  const restantesNaPassada = fila.length - tentativasOk.length
  const faltandoAgora = servidores.filter((f: any) => !naFolha(f)).length
  const upd: any = {
    atualizado_em: new Date().toISOString(),
    total_servidores: servidores.length,
    na_folha: servidores.length - faltandoAgora,
    faltando: faltandoAgora,
    consultas: Number(ctrl.consultas || 0) + consultas,
    ultimo_erro: erros ? `${erros} consulta(s) falharam nesta execução` : null,
  }
  // Passada terminada: para. Quem faltou pode ser tentado de novo clicando "Puxar" outra vez.
  if (restantesNaPassada <= 0) {
    upd.status = 'concluida'
    upd.concluida_em = new Date().toISOString()
  }
  const { error: eu } = await admin.from('giap_folha_controle').update(upd).eq('competencia', competencia)
  if (eu) throw eu

  // Atualiza Remunerações (2 últimos salários) com o que entrou.
  if (gravadas) {
    const { error: er } = await admin.rpc('fn_giap_alimentar_remuneracoes', { p_competencia: competencia })
    if (er) console.warn('[giap-folha-auto] remunerações:', er.message)
  }
  await admin.from('giap_folha_controle_log').insert({
    competencia, evento: 'lote',
    detalhes: { passada, fila: fila.length, processados: tentativasOk.length, achados, consultas, gravadas, erros, status: upd.status || 'puxando' },
  })
  return { competencia, passada, fila: fila.length, processados: tentativasOk.length, achados, gravadas, erros, faltando: faltandoAgora, status: upd.status || 'puxando' }
}

// ─── Handler ──────────────────────────────────────────────────────────────────
Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  if (req.method !== 'POST') return json({ error: 'Método não permitido.' }, 405)
  const inicio = Date.now()
  try {
    const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
      auth: { persistSession: false },
    })
    const body = await req.json().catch(() => ({}))
    let manual = false

    const cronToken = req.headers.get('x-giap-cron')
    if (cronToken) {
      const { data: cfg } = await admin.from('giap_folha_cron_config').select('token').eq('id', 1).maybeSingle()
      if (!cfg?.token || cfg.token !== cronToken) return json({ error: 'Chave da coleta agendada inválida.' }, 401)
    } else {
      const authHeader = req.headers.get('Authorization')
      if (!authHeader) return json({ error: 'Sessão não informada.' }, 401)
      const userClient = createClient(Deno.env.get('SUPABASE_URL')!, req.headers.get('apikey') || Deno.env.get('SUPABASE_ANON_KEY') || '', {
        global: { headers: { Authorization: authHeader } }, auth: { persistSession: false },
      })
      const { data: { user } } = await userClient.auth.getUser()
      if (!user) return json({ error: 'Sessão inválida ou expirada.' }, 401)
      const { data: perfil } = await userClient.from('usuarios_sistema').select('perfil, ativo').eq('user_id', user.id).maybeSingle()
      if (perfil?.perfil !== 'coordenador' || perfil?.ativo === false) return json({ error: 'Somente a coordenação.' }, 403)
      manual = true
    }

    // Pedido manual de uma competência específica (ex.: mês que ficou para trás).
    const pedida = Number(body.competencia || 0)
    if (manual && pedida) {
      if (!/^20\d{2}(0[1-9]|1[0-2])$/.test(String(pedida))) return json({ error: 'Competência inválida (AAAAMM).' }, 400)
      // Mês já trabalhado: abre uma nova passada para tentar de novo só quem faltou.
      const { data: atual } = await admin.from('giap_folha_controle').select('status, passada').eq('competencia', pedida).maybeSingle()
      const passada = !atual ? 1 : atual.status === 'puxando' ? Number(atual.passada || 1) : Number(atual.passada || 1) + 1
      await admin.from('giap_folha_controle').upsert(
        { competencia: pedida, status: 'puxando', origem: 'manual', passada, proxima_em: null, concluida_em: null },
        { onConflict: 'competencia' },
      )
      await admin.from('giap_folha_controle_log').insert({ competencia: pedida, evento: 'pedido_manual', detalhes: {} })
    }

    // Trava simples: não roda duas execuções ao mesmo tempo.
    const { data: trava } = await admin.rpc('giap_folha_pegar_trava', { p_segundos: 140 })
    if (trava === false) return json({ ok: true, ocupado: true, msg: 'Já existe uma execução em andamento.' })

    try {
      // Verificar folha nova só quando a coordenação pede (botão "Verificar folha nova").
      const deteccao = body.detectar ? await detectarFolhaNova(admin, await abrirSessao()) : null

      const { data: abertas } = await admin.from('giap_folha_controle').select('*')
        .eq('status', 'puxando').order('competencia', { ascending: false })
      // Pedido manual primeiro (quem clicou quer ver aquele mês), depois o mais recente.
      const fila = (abertas || []).sort((a: any, b: any) =>
        (a.origem === 'manual' ? 0 : 1) - (b.origem === 'manual' ? 0 : 1) || b.competencia - a.competencia)
      const lotes: any[] = []
      for (const ctrl of fila) {
        if (Date.now() - inicio > ORCAMENTO_MS - 15_000) break
        lotes.push(await puxarLote(admin, ctrl, inicio))
      }
      return json({ ok: true, deteccao, lotes, ms: Date.now() - inicio })
    } finally {
      await admin.rpc('giap_folha_soltar_trava')
    }
  } catch (e) {
    console.error('[giap-folha-auto]', e)
    return json({ error: e instanceof Error ? e.message : String(e) }, 500)
  }
})
