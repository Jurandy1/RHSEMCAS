import { createClient } from 'jsr:@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8' },
  })

const semAcento = (s: string) =>
  String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')

const chave = (s: string) => semAcento(s).toLowerCase().replace(/[^a-z0-9]/g, '')

function parseCsv(texto: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let campo = ''
  let aspas = false
  for (let i = 0; i < texto.length; i++) {
    const c = texto[i]
    if (c === '"') {
      if (aspas && texto[i + 1] === '"') {
        campo += '"'
        i++
      } else {
        aspas = !aspas
      }
    } else if (c === ';' && !aspas) {
      row.push(campo.trim())
      campo = ''
    } else if ((c === '\n' || c === '\r') && !aspas) {
      if (c === '\r' && texto[i + 1] === '\n') i++
      row.push(campo.trim())
      campo = ''
      if (row.some((v) => v !== '')) rows.push(row)
      row = []
    } else {
      campo += c
    }
  }
  if (campo || row.length) {
    row.push(campo.trim())
    if (row.some((v) => v !== '')) rows.push(row)
  }
  return rows
}

function numeroBr(v: unknown): number | null {
  const s = String(v ?? '').trim()
  if (!s) return null
  const n = Number(s.replace(/\./g, '').replace(',', '.').replace(/[^0-9.-]/g, ''))
  return Number.isFinite(n) ? n : null
}

function dataBr(v: unknown): string | null {
  const s = String(v ?? '').trim()
  if (!s) return null
  const m = s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/)
  if (!m) return null
  return `${m[3]}-${m[2]}-${m[1]}`
}

function normalizarNome(s: unknown): string | null {
  const n = semAcento(String(s ?? '')).toUpperCase().replace(/[^A-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ').trim()
  return n || null
}

function normalizarMatricula(v: unknown): string {
  return String(v ?? '').replace(/\D/g, '').replace(/^0+/, '')
}

async function listarMatriculasFuncionarios(admin: any): Promise<Set<string>> {
  const matriculas = new Set<string>()
  for (let from = 0; ; from += 1000) {
    const { data, error } = await admin.from('funcionarios')
      .select('matricula').not('matricula', 'is', null).range(from, from + 999)
    if (error) throw error
    for (const row of data || []) {
      const matricula = normalizarMatricula(row.matricula)
      if (matricula) matriculas.add(matricula)
    }
    if (!data || data.length < 1000) break
  }
  return matriculas
}

async function registrarPendenciasNaoEncontradas(admin: any, registros: any[]) {
  const matriculasRh = await listarMatriculasFuncionarios(admin)
  const maisRecentes = new Map<string, any>()
  for (const registro of registros) {
    const matricula = normalizarMatricula(registro.matricula)
    if (!matricula || matriculasRh.has(matricula)) continue
    const anterior = maisRecentes.get(matricula)
    if (!anterior || Number(registro.competencia) > Number(anterior.competencia)) {
      maisRecentes.set(matricula, registro)
    }
  }

  const naoEncontrados = [...maisRecentes.values()]
  if (!naoEncontrados.length) return { nao_encontrados: 0, pendencias_criadas: 0 }

  const existentes = new Set<string>()
  const matriculas = naoEncontrados.map((r) => String(r.matricula))
  for (let i = 0; i < matriculas.length; i += 150) {
    const { data, error } = await admin.from('funcionarios_folha_pendentes')
      .select('matricula').in('matricula', matriculas.slice(i, i + 150))
    if (error) throw error
    for (const row of data || []) existentes.add(normalizarMatricula(row.matricula))
  }

  const novas = naoEncontrados
    .filter((r) => !existentes.has(normalizarMatricula(r.matricula)))
    .map((r) => ({
      matricula: String(r.matricula),
      nome: String(r.funcionario),
      data_admissao: r.admissao || null,
      lotacao_origem: r.lotacao || null,
      cargo_origem: r.cargo_origem || r.cargo_comissionado || null,
      status: 'pendente',
      observacao: `Não encontrado no cadastro do RH (upload de remuneração ${Math.floor(Number(r.competencia) / 100)}/${String(Number(r.competencia) % 100).padStart(2, '0')}).`,
    }))

  for (let i = 0; i < novas.length; i += 200) {
    const lote = novas.slice(i, i + 200)
    let { error } = await admin.from('funcionarios_folha_pendentes').insert(lote)
    // Se a tabela não tiver a coluna observacao, grava sem ela.
    if (error && /observacao/i.test(error.message || '')) {
      ({ error } = await admin.from('funcionarios_folha_pendentes')
        .insert(lote.map(({ observacao: _o, ...resto }) => resto)))
    }
    if (error) throw error
  }
  return { nao_encontrados: naoEncontrados.length, pendencias_criadas: novas.length }
}

function converterArquivo(nome: string, conteudo: string) {
  const rows = parseCsv(conteudo.replace(/^\uFEFF/, ''))
  if (rows.length < 2) throw new Error(`${nome}: arquivo vazio ou sem linhas de dados.`)
  const headers = rows[0].map(chave)
  const obrigatorias = ['lotacao', 'matricula', 'funcionario', 'ano', 'mes', 'liquido']
  for (const col of obrigatorias) {
    if (!headers.includes(col)) throw new Error(`${nome}: coluna obrigatória ausente (${col}).`)
  }
  const get = (row: string[], col: string) => row[headers.indexOf(col)] ?? ''
  const registros: any[] = []
  let ignoradas = 0
  for (const row of rows.slice(1)) {
    const ano = Number(get(row, 'ano'))
    const mes = Number(get(row, 'mes'))
    const matricula = String(get(row, 'matricula')).trim()
    const funcionario = String(get(row, 'funcionario')).trim()
    // As três linhas finais do export são totais, sem ano/mês/nome.
    if (!ano && !mes && !funcionario) { ignoradas++; continue }
    if (!/^20\d{2}$/.test(String(ano)) || mes < 1 || mes > 12 || !matricula || !funcionario) {
      throw new Error(`${nome}: linha inválida para ${funcionario || matricula || 'registro sem identificação'}.`)
    }
    const cpf = String(get(row, 'cpf')).replace(/\D/g, '') || null
    registros.push({
      competencia: ano * 100 + mes,
      codigo_instituicao: 1,
      codigo_orgao: '9',
      lotacao: String(get(row, 'lotacao')).trim() || null,
      matricula,
      cpf,
      funcionario,
      funcionario_norm: normalizarNome(funcionario),
      cargo_origem: String(get(row, 'cargoorigem')).trim() || null,
      cargo_comissionado: String(get(row, 'cargocomissionado')).trim() || null,
      horas_semanais: numeroBr(get(row, 'horassemanais')),
      vencimento_base: numeroBr(get(row, 'vencimentobase')),
      proventos: numeroBr(get(row, 'proventos')),
      descontos: numeroBr(get(row, 'descontos')),
      liquido: numeroBr(get(row, 'liquido')),
      admissao: dataBr(get(row, 'admissao')),
      demissao: dataBr(get(row, 'demissao')),
      raw_json: {
        origem: 'upload_csv',
        arquivo: nome,
        nivel: String(get(row, 'nivel')).trim() || null,
      },
      fetched_at: new Date().toISOString(),
    })
  }
  return { registros, ignoradas }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  if (req.method !== 'POST') return json({ error: 'Método não permitido.' }, 405)
  try {
    const authHeader = req.headers.get('Authorization')
    if (!authHeader) return json({ error: 'Sessão não informada.' }, 401)
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!
    const anonKey = req.headers.get('apikey') || Deno.env.get('SUPABASE_ANON_KEY') || ''
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || ''
    if (!serviceKey) return json({ error: 'SUPABASE_SERVICE_ROLE_KEY não configurada.' }, 500)

    const userClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authHeader } },
      auth: { persistSession: false },
    })
    const { data: { user }, error: userError } = await userClient.auth.getUser()
    if (userError || !user) return json({ error: 'Sessão inválida ou expirada.' }, 401)
    const { data: perfil } = await userClient.from('usuarios_sistema')
      .select('perfil, ativo').eq('user_id', user.id).maybeSingle()
    if (perfil?.perfil !== 'coordenador' || perfil?.ativo === false) {
      return json({ error: 'Somente a coordenação pode importar remunerações.' }, 403)
    }

    const body = await req.json().catch(() => ({}))
    const arquivos = Array.isArray(body.arquivos) ? body.arquivos : []
    if (!arquivos.length || arquivos.length > 12) {
      return json({ error: 'Envie de 1 a 12 arquivos CSV.' }, 400)
    }
    const totalBytes = arquivos.reduce((n: number, a: any) => n + new TextEncoder().encode(String(a?.conteudo || '')).length, 0)
    if (totalBytes > 8 * 1024 * 1024) return json({ error: 'Os arquivos ultrapassam o limite total de 8 MB.' }, 413)

    const mapa = new Map<string, any>()
    let ignoradas = 0
    for (const arq of arquivos) {
      const nome = String(arq?.nome || 'arquivo.csv')
      if (!/\.csv$/i.test(nome)) throw new Error(`${nome}: extensão inválida.`)
      const convertido = converterArquivo(nome, String(arq?.conteudo || ''))
      ignoradas += convertido.ignoradas
      for (const r of convertido.registros) {
        mapa.set(`${r.competencia}|${r.matricula}|${r.codigo_instituicao}`, r)
      }
    }
    const registros = [...mapa.values()]
    if (!registros.length) return json({ error: 'Nenhuma linha válida encontrada.' }, 400)

    const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } })
    for (let i = 0; i < registros.length; i += 300) {
      const { error } = await admin.from('folha_pmsl').upsert(registros.slice(i, i + 300), {
        onConflict: 'competencia,matricula,codigo_instituicao',
      })
      if (error) throw error
    }

    const competencias = [...new Set(registros.map((r) => Number(r.competencia)))].sort((a, b) => a - b)
    let vinculados = 0
    const resultados: any[] = []
    for (const competencia of competencias) {
      const { data, error } = await admin.rpc('fn_giap_alimentar_remuneracoes', { p_competencia: competencia })
      if (error) throw error
      resultados.push(data)
      vinculados += Number(data?.gravados || 0)
    }
    const pendencias = await registrarPendenciasNaoEncontradas(admin, registros)

    return json({
      ok: true,
      arquivos: arquivos.length,
      registros: registros.length,
      linhas_ignoradas: ignoradas,
      competencias,
      vinculados,
      ...pendencias,
      resultados,
    })
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 400)
  }
})
