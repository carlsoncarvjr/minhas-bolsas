// Servidor do portal de bolsas (Cloudflare Worker, plano grátis). Separado do B13.
//
//   POST /interpretar  recebe a foto de uma página do caderno ou a frase falada ("vendi a caramelo pra Ana por 150")
//                      e devolve uma lista de lançamentos para conferir na tela. Nada é gravado aqui:
//                      quem grava é o próprio portal, depois do "Lançar". Cada chamada soma o gasto do dia.
//   POST /lembrete/... liga o aviso no celular (chave, ligar, teste).
//   Todo dia às 9h (cron) lê as vendas no Firestore e avisa quem ela combinou de cobrar.
//   GET  /gasto        quanto a IA gastou por dia (para a página gasto.html). Só com o código do gasto.
//
// Variáveis (wrangler.toml e `wrangler secret put`). Passo a passo em servidor/LEIA-ME.md.
//   ANTHROPIC_API_KEY  chave da API da Anthropic (secreto)
//   CODIGO             o mesmo código do link do portal (secreto)
//   GASTO_CODIGO       código do link da página de gasto (secreto)
//   LIMITE_MES_USD     teto de gasto por mês em dólar; passou, a IA para até o mês virar (padrão 10)
//   SITE_URL           endereço do portal, ex.: https://carlsoncarvjr.github.io (sem barra no fim)
//   MODELO             opcional; padrão claude-opus-5-5
//   VAPID_JWK          chave que assina os avisos no celular (secreto, gerada uma vez)
//   PROJETO            projeto do Firebase
//   USO                (KV) também guarda os aparelhos que recebem aviso (push:...); onde fica o gasto de cada dia

const MODELO_PADRAO = 'claude-opus-5-5';
const API = 'https://api.anthropic.com/v1/messages';

export default {
  async scheduled(ev, env, ctx) {
    ctx.waitUntil(lembrar(env));
  },
  async fetch(req, env) {
    const url = new URL(req.url);
    const cors = corsHeaders(req, env);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (req.method === 'GET' && url.pathname === '/') return json({ ok: true, servico: 'Minhas Bolsas' }, 200, cors);
    try {
      if (req.method === 'GET' && url.pathname === '/gasto') {
        if (!env.GASTO_CODIGO || !igual(req.headers.get('X-Codigo'), env.GASTO_CODIGO)) throw falha('Link do gasto inválido.', 403);
        return json(await relatorio(env), 200, cors);
      }
      const lembrete = { '/lembrete/chave': chaveLembrete, '/lembrete/ligar': ligarLembrete, '/lembrete/teste': testarLembrete }[url.pathname];
      if (req.method !== 'POST' || (url.pathname !== '/interpretar' && !lembrete)) return json({ erro: 'Caminho não encontrado' }, 404, cors);
      if (!env.CODIGO || !igual(req.headers.get('X-Codigo'), env.CODIGO)) throw falha('Link inválido. Abra o portal pelo link que você recebeu.', 403);
      const b = await req.json().catch(() => null);
      if (!b) throw falha('Pedido inválido');
      return json(await (lembrete || interpretar)(env, b), 200, cors);
    } catch (e) {
      if (!e.publico) console.error(e);
      return json({ erro: e.publico ? e.message : 'Não consegui entender agora. Tente de novo em instantes.' }, e.status || 500, cors);
    }
  }
};

/* ---------------- IA ---------------- */
const NULO = (t) => ({ anyOf: [{ type: t }, { type: 'null' }] });
const ESQUEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['itens', 'observacao'],
  properties: {
    observacao: NULO('string'),
    itens: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['tipo', 'bolsaId', 'bolsaNome', 'qtd', 'valor', 'precoVenda', 'clienteId', 'clienteNome', 'pago', 'recebido', 'forma', 'vence', 'proximo', 'data', 'texto', 'duvida'],
        properties: {
          tipo: { type: 'string', enum: ['venda', 'entrada', 'saida', 'pagamento'] },
          bolsaId: NULO('string'),
          bolsaNome: NULO('string'),
          qtd: { type: 'integer' },
          valor: NULO('number'),
          precoVenda: NULO('number'),
          clienteId: NULO('string'),
          clienteNome: NULO('string'),
          pago: { type: 'boolean' },
          recebido: NULO('number'),
          forma: { anyOf: [{ type: 'string', enum: ['Pix', 'Dinheiro', 'Crédito', 'Débito'] }, { type: 'null' }] },
          vence: NULO('string'),
          proximo: NULO('number'),
          data: NULO('string'),
          texto: { type: 'string' },
          duvida: NULO('string')
        }
      }
    }
  }
};

const INSTRUCOES = `Você ajuda uma revendedora de bolsas no Brasil, que não tem costume com tecnologia, a lançar o que ela vendeu e recebeu.
Ela trabalha em comodato: as bolsas são da fornecedora, ela NÃO compra nem paga por elas, e ganha uma comissão sobre cada venda. Não existe custo.
Você recebe a frase que ela falou ou a foto de uma página do caderno dela, escrita à mão, e devolve a lista de lançamentos.

Tipos:
- "venda": ela vendeu. "valor" = preço de UMA bolsa (se ela disse o total de várias, divida pela quantidade).
- "entrada": chegaram bolsas para ela vender (mesmo que ela diga "comprei", "peguei" ou "recebi bolsa"). "valor" = null. "precoVenda" = por quanto vai vender UMA, se aparecer.
- "saida": a bolsa saiu sem venda (devolveu à fornecedora, estragou, deu de presente, ficou para ela). "valor" = null.
- "pagamento": uma cliente pagou o que devia. "valor" = quanto pagou (null se pagou tudo). "bolsaId" e "bolsaNome" = null, "qtd" = 1.

Bolsas e clientes:
- Use "bolsaId" de uma bolsa da lista SÓ quando tiver certeza de que é ela (pela cor, material, modelo ou apelido). Sempre preencha "bolsaNome" com um nome curto, como ela chamaria.
- Se não achar a bolsa na lista, "bolsaId" = null e "bolsaNome" = nome curto e descritivo (ex.: "Tote caramelo").
- Mesma regra para "clienteId" e "clienteNome". Sem nome de cliente, os dois null.

Pagamento da venda:
- "pago" = true só se a cliente já pagou tudo. É false quando ela disser fiado, vai pagar, deve, depois, a receber, pendente, deu uma parte. Se não falar de pagamento, true.
- "recebido" = quanto a cliente já deu no total, quando deu só uma parte (ex.: "deu 200 e o resto dia 10" → pago=false, recebido=200). Senão null.
- "forma" = Pix, Dinheiro, Crédito ou Débito, do que já foi pago, se ela disser. "Cartão" sem dizer qual = Crédito. Senão null.
- "vence" = dia combinado para pagar o que falta, AAAA-MM-DD, sempre de hoje em diante ("dia 10" = próximo dia 10; "sexta" = próxima sexta; "semana que vem" = daqui a 7 dias). Sem dia combinado, null. No caderno, use a data escrita mesmo que já tenha passado.
- "proximo" = quanto ela vai dar nesse dia, se for só uma parte do que falta. Se for tudo que falta ou ela não disser, null.
- Em "pagamento", "forma", "vence" e "proximo" seguem a mesma regra. Nos outros tipos: recebido, forma, vence e proximo = null.

Datas e números:
- "data" no formato AAAA-MM-DD. Datas escritas como 12/11 ou 12/11/25 são dia/mês/ano. Sem data, null.
- Valores em reais como número: "150" = 150, "89,90" = 89.9, "1.200" = 1200, "1,5 mil" = 1500.
- "qtd" é a quantidade (1 se não disser).

Caderno:
- Leia linha por linha. Cada linha que for uma chegada, venda, saída ou pagamento vira um item. Ignore rabiscos, somas e totais.
- "texto" = a linha original como está escrita (ou a frase falada), para ela conferir.
- Se uma linha tiver só nome e dois valores (ex.: "bolsa preta 60 / 120"), não adivinhe: trate como venda pelo maior valor, com o menor em "recebido" e pago=false, e explique em "duvida".
- Quando não tiver certeza de algo (letra difícil, valor que pode ser outro, bolsa que pode ser outra), preencha "duvida" com uma frase curta e simples. Senão null.
- Nunca invente lançamento que não está escrito ou falado.

"observacao": frase curta se algo da página não pôde ser lido, senão null.`;

async function interpretar(env, b) {
  if (!env.ANTHROPIC_API_KEY) throw falha('O servidor ainda não tem a chave da IA.', 503);
  const tipo = b.tipo === 'caderno' ? 'caderno' : 'voz';
  const limite = Number(env.LIMITE_MES_USD) || 10;
  if ((await gastoDoMes(env)) >= limite)
    throw falha('O limite de uso da IA deste mês acabou. Lance pelos botões Vendi e Chegou bolsa, ou fale com o Carlson.', 429);
  const conteudo = [];
  if (tipo === 'caderno') {
    const m = String(b.imagem || '').match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
    if (!m) throw falha('Mande a foto da página do caderno.');
    if (m[2].length > 6_000_000) throw falha('Foto grande demais.', 413);
    conteudo.push({ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } });
  } else {
    const t = String(b.texto || '').trim();
    if (t.length < 3) throw falha('Não ouvi nada. Tente falar de novo.');
    if (t.length > 2000) throw falha('Fala muito longa. Diga uma coisa de cada vez.');
  }
  const bolsas = (Array.isArray(b.bolsas) ? b.bolsas : []).slice(0, 400)
    .map((x) => `- id=${limpa(x.id, 40)} | ${limpa(x.nome, 80)} | vendo ${num(x.preco)} | em casa ${num(x.qtd)}`).join('\n') || '(nenhuma)';
  const clientes = (Array.isArray(b.clientes) ? b.clientes : []).slice(0, 400)
    .map((x) => `- id=${limpa(x.id, 40)} | ${limpa(x.nome, 60)} | deve ${num(x.deve)}`).join('\n') || '(nenhuma)';
  const hoje = /^\d{4}-\d{2}-\d{2}$/.test(b.hoje || '') ? b.hoje : new Date().toISOString().slice(0, 10);
  conteudo.push({
    type: 'text',
    text: `Hoje é ${hoje}.\n\nBOLSAS CADASTRADAS:\n${bolsas}\n\nCLIENTES CADASTRADAS:\n${clientes}\n\n` +
      (tipo === 'caderno' ? 'Leia a página do caderno da foto acima.' : `Ela falou: "${String(b.texto).trim()}"`)
  });

  let r;
  try {
    r = await fetch(API, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': env.ANTHROPIC_API_KEY,
        'anthropic-version': '2026-10-21',
        'anthropic-beta': 'server-side-fallback-2026-07-01'
      },
      body: JSON.stringify({
        model: env.MODELO || MODELO_PADRAO,
        max_tokens: 16000,
        fallbacks: 'default',
        system: INSTRUCOES,
        output_config: { effort: tipo === 'caderno' ? 'medium' : 'low', format: { type: 'json_schema', schema: ESQUEMA } },
        messages: [{ role: 'user', content: conteudo }]
      })
    });
  } catch (e) {
    throw falha('Sem conexão com a IA agora. Tente de novo.', 502);
  }
  if (!r.ok) {
    console.error('anthropic', r.status, await r.text().catch(() => ''));
    throw falha(r.status === 429 || r.status === 529 ? 'A IA está ocupada. Tente de novo em um minuto.' : 'Não consegui entender agora. Tente de novo.', 502);
  }
  const d = await r.json();
  await registrar(env, tipo, d).catch((e) => console.error('uso', e));
  if (d.stop_reason === 'refusal') throw falha('Não consegui ler isso. Tente de novo ou lance na mão.', 422);
  if (d.stop_reason === 'max_tokens') throw falha('Página com coisa demais. Fotografe metade de cada vez.', 422);
  const txt = (d.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
  let out;
  try { out = JSON.parse(txt); } catch { throw falha('Não consegui entender a resposta. Tente de novo.', 422); }
  const itens = (out.itens || []).slice(0, 80).map(limpaItem);
  return { itens, observacao: out.observacao || null };
}

function limpaItem(i) {
  const n = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v * 100) / 100 : null);
  return {
    tipo: ['venda', 'entrada', 'saida', 'pagamento'].includes(i.tipo) ? i.tipo : 'venda',
    bolsaId: i.bolsaId ? limpa(i.bolsaId, 40) : null,
    bolsaNome: i.bolsaNome ? limpa(i.bolsaNome, 80) : null,
    qtd: Math.min(999, Math.max(1, Math.round(Number(i.qtd) || 1))),
    valor: n(i.valor),
    precoVenda: n(i.precoVenda),
    clienteId: i.clienteId ? limpa(i.clienteId, 40) : null,
    clienteNome: i.clienteNome ? limpa(i.clienteNome, 60) : null,
    pago: i.pago !== false,
    recebido: i.pago === false ? n(i.recebido) : null,
    forma: ['Pix', 'Dinheiro', 'Crédito', 'Débito'].includes(i.forma) ? i.forma : null,
    vence: /^\d{4}-\d{2}-\d{2}$/.test(i.vence || '') ? i.vence : null,
    proximo: n(i.proximo),
    data: /^\d{4}-\d{2}-\d{2}$/.test(i.data || '') ? i.data : null,
    texto: limpa(i.texto, 200),
    duvida: i.duvida ? limpa(i.duvida, 200) : null
  };
}

/* ---------------- lembrete de cobrança ---------------- */
const b64u = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const deB64u = (s) => Uint8Array.from(atob(String(s).replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const txt8 = (s) => new TextEncoder().encode(s);
const junta = (...p) => { const r = new Uint8Array(p.reduce((t, x) => t + x.length, 0)); let i = 0; for (const x of p) { r.set(x, i); i += x.length; } return r; };
const reais = (n) => 'R$ ' + n.toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+,)/g, '.');

function vapid(env) {
  if (!env.VAPID_JWK) throw falha('Os lembretes ainda não foram ligados no servidor.', 503);
  const jwk = JSON.parse(env.VAPID_JWK);
  return { jwk, publica: b64u(junta(new Uint8Array([4]), deB64u(jwk.x), deB64u(jwk.y))) };
}
const chaveLembrete = async (env) => ({ chave: vapid(env).publica });

// Só aceita os serviços de aviso dos navegadores.
function aparelho(b) {
  let host = '';
  try { const u = new URL(b.endpoint); if (u.protocol === 'https:') host = u.hostname; } catch {}
  if (!/(^|\.)(googleapis\.com|push\.apple\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/.test(host) || !b.keys?.p256dh || !b.keys?.auth) throw falha('Aparelho inválido.');
  return { endpoint: b.endpoint, keys: { p256dh: b.keys.p256dh, auth: b.keys.auth } };
}
async function ligarLembrete(env, b) {
  const a = aparelho(b);
  const id = b64u(await crypto.subtle.digest('SHA-256', txt8(a.endpoint)));
  const novo = JSON.stringify(a);
  if ((await env.USO.get('push:' + id)) !== novo) await env.USO.put('push:' + id, novo);
  return { ok: true };
}
async function testarLembrete(env, b) {
  const st = await avisar(env, aparelho(b), { titulo: 'Lembrete funcionando', texto: 'É assim que vou lembrar você de cobrar.' });
  if (st >= 400) throw falha('O celular recusou o aviso (' + st + ').', 502);
  return { ok: true };
}

// Web Push (RFC 8291 e 8292): conteúdo cifrado para o aparelho e assinado com a chave VAPID.
async function avisar(env, a, dados) {
  const { jwk, publica } = vapid(env);
  const ua = deB64u(a.keys.p256dh);
  const par = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const as = new Uint8Array(await crypto.subtle.exportKey('raw', par.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', ua, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const segredo = await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, par.privateKey, 256);
  const hkdf = async (ikm, salt, info, n) => new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']), n * 8));
  const ikm = await hkdf(segredo, deB64u(a.keys.auth), junta(txt8('WebPush: info\0'), ua, as), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await crypto.subtle.importKey('raw', await hkdf(ikm, salt, txt8('Content-Encoding: aes128gcm\0'), 16), 'AES-GCM', false, ['encrypt']);
  const nonce = await hkdf(ikm, salt, txt8('Content-Encoding: nonce\0'), 12);
  const cifrado = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, cek, junta(txt8(JSON.stringify(dados)), new Uint8Array([2]))));
  const corpo = junta(salt, new Uint8Array([0, 0, 16, 0, 65]), as, cifrado);

  const parte = (o) => b64u(txt8(JSON.stringify(o)));
  const jwt = parte({ typ: 'JWT', alg: 'ES256' }) + '.' + parte({ aud: new URL(a.endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: env.SITE_URL });
  const chave = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const ass = b64u(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, chave, txt8(jwt)));
  const r = await fetch(a.endpoint, {
    method: 'POST', body: corpo,
    headers: { Authorization: `vapid t=${jwt}.${ass}, k=${publica}`, 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '43200', Urgency: 'high' }
  });
  if (!r.ok) console.error('aviso', r.status, await r.text().catch(() => ''));
  return r.status;
}

async function vendasEmAberto(env) {
  const base = `https://firestore.googleapis.com/v1/projects/${env.PROJETO}/databases/(default)/documents/lojas/${env.CODIGO}/movimentos?pageSize=300`
    + ['tipo', 'preco', 'qtd', 'pago', 'pagamentos', 'vence', 'proximo', 'clienteNome'].map((c) => '&mask.fieldPaths=' + c).join('');
  const val = (v) => (!v ? undefined : v.arrayValue ? (v.arrayValue.values || []).map(val) : v.mapValue ? campos(v.mapValue.fields) : 'integerValue' in v ? Number(v.integerValue) : 'nullValue' in v ? null : Object.values(v)[0]);
  const campos = (f) => Object.fromEntries(Object.entries(f || {}).map(([k, v]) => [k, val(v)]));
  const todas = [];
  let pag = '';
  do {
    const r = await fetch(base + (pag && '&pageToken=' + encodeURIComponent(pag)));
    if (!r.ok) throw new Error('Firestore ' + r.status);
    const d = await r.json();
    todas.push(...(d.documents || []).map((x) => campos(x.fields)));
    pag = d.nextPageToken || '';
  } while (pag);
  return todas.filter((m) => m.tipo === 'venda' && !m.pago && m.vence);
}

// Avisa no dia combinado e de novo 3 e 7 dias depois, se ainda não pagou.
async function lembrar(env) {
  const hoje = diaBR();
  const atraso = (d) => Math.round((Date.parse(hoje) - Date.parse(d)) / 864e5);
  const pessoas = {};
  for (const m of await vendasEmAberto(env)) {
    const dias = atraso(m.vence);
    if (![0, 3, 7].includes(dias)) continue;
    const falta = m.preco * m.qtd - (m.pagamentos || []).reduce((t, x) => t + (x.valor || 0), 0);
    if (falta <= 0.009) continue;
    const k = m.clienteNome || 'Cliente';
    pessoas[k] = pessoas[k] || { valor: 0, dias };
    pessoas[k].valor += m.proximo ? Math.min(m.proximo, falta) : falta;
    pessoas[k].dias = Math.max(pessoas[k].dias, dias);
  }
  const lista = Object.entries(pessoas);
  if (!lista.length) return 0;
  const dados = {
    titulo: lista.length === 1 ? `Hora de cobrar ${lista[0][0]}` : `Hora de cobrar ${lista.length} clientes`,
    texto: lista.slice(0, 8).map(([n, p]) => `${n}: ${reais(p.valor)}${p.dias ? ` (${p.dias} dias de atraso)` : ''}`).join('\n')
  };
  const { keys } = await env.USO.list({ prefix: 'push:' });
  for (const k of keys) {
    const st = await avisar(env, JSON.parse(await env.USO.get(k.name)), dados).catch((e) => console.error('aviso', e));
    if (st === 404 || st === 410) await env.USO.delete(k.name);
  }
  return lista.length;
}

/* ---------------- gasto ---------------- */
// Preço por milhão de tokens (entrada, saída), em dólar. Modelo fora da tabela usa o do Opus 5.5.
const PRECOS = {
  'claude-opus-5-5': [4, 20], 'claude-sonnet-5-5': [2, 10], 'claude-haiku-5-5': [0.1, 0.5],
  'claude-opus-5': [5, 25], 'claude-opus-4-8': [5, 25], 'claude-sonnet-5': [2, 10]
};
const diaBR = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10); // horário de Brasília

function custo(d) {
  const u = d.usage || {};
  const [pe, ps] = PRECOS[d.model] || PRECOS['claude-opus-5-5'];
  const entrada = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) * 1.25 + (u.cache_read_input_tokens || 0) * 0.1;
  return (entrada * pe + (u.output_tokens || 0) * ps) / 1e6;
}

async function registrar(env, tipo, d) {
  if (!env.USO) return;
  const k = 'dia:' + diaBR();
  const x = JSON.parse((await env.USO.get(k)) || '{}');
  x.voz = (x.voz || 0) + (tipo === 'voz' ? 1 : 0);
  x.caderno = (x.caderno || 0) + (tipo === 'caderno' ? 1 : 0);
  x.entrada = (x.entrada || 0) + (d.usage?.input_tokens || 0);
  x.saida = (x.saida || 0) + (d.usage?.output_tokens || 0);
  x.usd = Math.round(((x.usd || 0) + custo(d)) * 1e6) / 1e6;
  await env.USO.put(k, JSON.stringify(x), { expirationTtl: 400 * 86400 });
}

async function gastoDoMes(env) {
  if (!env.USO) return 0;
  const mes = diaBR().slice(0, 7);
  const lista = await env.USO.list({ prefix: 'dia:' + mes });
  let t = 0;
  for (const k of lista.keys) t += JSON.parse((await env.USO.get(k.name)) || '{}').usd || 0;
  return t;
}

async function relatorio(env) {
  const dias = {};
  if (env.USO) {
    let cursor;
    do {
      const l = await env.USO.list({ prefix: 'dia:', cursor });
      for (const k of l.keys) dias[k.name.slice(4)] = JSON.parse((await env.USO.get(k.name)) || '{}');
      cursor = l.list_complete ? null : l.cursor;
    } while (cursor);
  }
  return { dias, limiteMesUsd: Number(env.LIMITE_MES_USD) || 10, modelo: env.MODELO || MODELO_PADRAO, hoje: diaBR() };
}

// Compara sem vazar pelo tempo de resposta.
function igual(a, b) {
  a = String(a || ''); b = String(b || '');
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

/* ---------------- utilidades ---------------- */
function falha(msg, status = 400) {
  const e = new Error(msg);
  e.publico = true;
  e.status = status;
  return e;
}
const limpa = (s, max) => String(s ?? '').replace(/[\r\n|]+/g, ' ').trim().slice(0, max);
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

function corsHeaders(req, env) {
  const origem = req.headers.get('Origin') || '';
  const site = String(env.SITE_URL || '').replace(/\/+$/, '');
  const ok = origem && (origem === site || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origem));
  return {
    'Access-Control-Allow-Origin': ok ? origem : site || 'null',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Codigo',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin'
  };
}

function json(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers } });
}
