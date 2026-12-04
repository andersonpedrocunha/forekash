/* ═══════════════════════════════════════════════════════════════════════
   MR KASH FORA DA ABA
   ═══════════════════════════════════════════════════════════════════════
   Duas bocas, uma cabeça:
   - scheduled()  → os avisos do mês no canal da empresa
   - fetch()      → responde quando chamam no Slack; o resto do site segue
                    sendo servido pelos assets, exatamente como antes

   Tudo que não for /api/ cai em env.ASSETS.fetch — o site não muda de
   comportamento por existir um Worker na frente.                          */

import { carregar, briefing, consultar, vocabulario, criarLancamento,
         salvarMemoria, grafico, GRAFICOS } from './forekash.js';
import { perguntar, postar, assinaturaValida, APRENDER,
         LANCAR, GRAFICAR, separarLancamento, separarMemoria,
         cartaoLancamento, analisarNoticias, copilotar, lerDiagnostico,
         lerPatrimonio } from './mrkash.js';
import { acompanharReceitas, avisarLancamentos } from './acompanhar.js';
import { montarDeck, renderDeck, narrarDeck, assinarDeck, conferirDeck, listaTemas } from './deck.js';

/* Toda resposta do modelo passa por aqui antes de virar mensagem.
   A marca sai do texto SEMPRE; gravar é que depende de quem falou — memória
   muda toda resposta seguinte, inclusive as que o time inteiro lê, então
   ensinar é escrita e segue a mesma trava do lançamento. */
async function colher(env, cfg, resp, quem){
  const { prosa, fatos } = separarMemoria(resp);
  const texto = prosa || resp;
  if(!fatos.length) return texto;
  /* Ensinar é escrita e segue a trava do lançamento. Mas em silêncio não:
     quem não pode ensinar precisa saber que não pegou, senão repete a
     correção pra sempre achando que funcionou. O id vai junto porque o
     erro mais comum aqui é um id colado pela metade na variável. */
  if(!podeEscrever(cfg, quem))
    return texto + '\n\n_Isso eu não guardo: ensinar é só pra quem pode escrever no ' +
           'Forekash, e teu id (`' + quem + '`) não está na lista._';
  /* Gravar é esperado, não disparado e esquecido. Memória que falhou em
     silêncio é pior que memória que não existe: ele segue achando que o
     MR KASH aprendeu, repete a correção daqui a um mês e descobre que
     nunca pegou. Uma ida ao Supabase custa menos que esse mal-entendido. */
  const erros = [], guardados = [];
  for(const f of fatos){
    try{
      const r = await salvarMemoria(env, f.fato, f.tag, !!f.corrige, quem);
      if(r) guardados.push(r.fato);
    }catch(e){ erros.push(e && e.message || 'erro'); }
  }
  if(erros.length)
    return texto + '\n\n_Não consegui guardar isso: ' + erros[0].slice(0, 140) +
           '. Me conta de novo depois._';
  /* Linha discreta, como no app. Existe porque sem ela ele não tem como
     saber se pegou: ficou ensinando no escuro e só descobria abrindo a
     tela do Forekash. */
  if(guardados.length)
    return texto + '\n\n_anotado · ' + guardados.join('_\n_anotado · ') + '_';
  return texto;
}

const ok = (t) => new Response(t || '', { status: 200 });

/* ══════════════════════════════════════════════════════════════════════
   INSTALAÇÃO DO SLACK — um clique, dentro do Forekash

   Antes: criar o app no painel do Slack, nove escopos, instalar, copiar
   dois segredos pro Cloudflare, duas URLs, dois comandos. Nove passos, e
   dois exigiam acesso que o usuário não tem.

   Agora: um app só, do Forekash, distribuído. O usuário clica em
   "Conectar", o Slack pede autorização, e o token daquele workspace volta
   pra cá amarrado à organização dele.

   O token mora no KV, não no Supabase: é credencial do workspace inteiro
   e o `module_blobs` é lido pelo navegador com a sessão do usuário.

   O que chega do Slack é roteado pelo `team_id` — é ele que diz de qual
   empresa é a mensagem. Sem isso, um segundo cliente conectaria e os
   avisos dele cairiam no canal do primeiro.                              */

/* ══ O QUE A CONEXÃO COM O SLACK PEDE — FONTE ÚNICA ════════════════════
   Esta lista existia em QUATRO lugares: a string do OAuth, a tabela do
   diagnóstico e os dois manifests. Quatro cópias da mesma verdade divergem —
   é questão de tempo até o app pedir um escopo que o diagnóstico não confere,
   ou prometer na tela algo que não pede.

   Agora o OAuth, o diagnóstico e a TELA saem daqui. O manifest continua
   separado porque o formato é do Slack, mas `scripts/check-escopos.js`
   compara os dois e reclama se saírem de sincronia.

   `pra` é o texto da tela do Forekash: o que a empresa ganha. `slack` é a
   justificativa que o painel do Slack exige por escopo — lá a pergunta é
   outra, "por que seu app precisa disso", e tem que ser funcional.

   A instalação pede TUDO de uma vez, de propósito. Pedir em fatias obriga a
   reinstalar a cada recurso novo, e até lá o recurso falha calado com
   `missing_scope` — foi o que aconteceu com `groups:history`. */
const SLACK_PERMISSOES = [
  { escopo:'chat:write',       pra:'Postar no canal que você escolher',
    slack:'O app publica avisos financeiros e cartões de acompanhamento nos canais que a empresa escolhe na própria tela de configuração.' },
  { escopo:'app_mentions:read', pra:'Responder quando alguém chamar o MR KASH',
    slack:'O app responde a perguntas quando é mencionado em um canal; sem isso ele não recebe a menção.' },
  { escopo:'commands',         pra:'Os comandos /mrkash e /grafico',
    slack:'O app oferece comandos de barra para consultar números financeiros sem sair do Slack.' },
  { escopo:'im:read',          pra:'Receber mensagem direta',
    slack:'Usuários conversam com o app em mensagem direta para consultar dados; sem isso ele não recebe a conversa.' },
  { escopo:'im:history',       pra:'Manter o fio da conversa na DM',
    slack:'O app precisa do histórico da própria DM para responder com contexto, em vez de tratar cada pergunta isoladamente.' },
  { escopo:'im:write',         pra:'Abrir a DM para responder',
    slack:'O app abre a conversa direta para entregar respostas privadas a quem perguntou.' },
  { escopo:'channels:read',    pra:'Listar os canais públicos na hora de escolher',
    slack:'A tela de configuração mostra os canais disponíveis para a empresa escolher onde cada aviso cai.' },
  { escopo:'groups:read',      pra:'Listar também os canais privados',
    slack:'Mesma finalidade do channels:read, para os canais privados em que o app foi adicionado.' },
  { escopo:'channels:history', pra:'Conferir se o aviso já está no canal antes de postar',
    slack:'Antes de publicar um cartão, o app verifica no histórico recente se aquele mesmo cartão já foi publicado, para não repetir a mensagem. Procura uma marca técnica nas mensagens que ele próprio publicou.' },
  { escopo:'groups:history',   pra:'O mesmo, nos canais privados',
    slack:'Mesma finalidade do channels:history, para os canais privados em que o app foi adicionado.' },
  { escopo:'channels:join',    pra:'Entrar sozinho no canal que você escolher',
    slack:'Quando a empresa escolhe um canal público na tela, o app entra nele sozinho em vez de exigir um convite manual.' },
  { escopo:'users:read',       pra:'Listar o time para escolher quem pode pedir dados',
    slack:'A empresa define quais pessoas podem consultar informação financeira pelo app; a tela precisa listar os membros para essa escolha.' },
  { escopo:'reactions:write',  pra:'Marcar o ✅ de exemplo no aviso',
    slack:'O app adiciona uma reação de exemplo nos avisos para que a equipe confirme leitura com um clique.' },
  { escopo:'reactions:read',   pra:'Contar quem já confirmou',
    slack:'O app lê as reações dos próprios avisos para saber quem já confirmou.' }
];
const SLACK_ESCOPOS = SLACK_PERMISSOES.map(p => p.escopo).join(',');

/* O `state` viaja até o Slack e volta. Vai assinado porque é ele que diz
   em qual organização a instalação vai cair — sem assinatura, qualquer um
   forjaria um link que instala o Slack dele na empresa dos outros. */
async function _assinar(env, dados){
  const chave = await crypto.subtle.importKey('raw',
    new TextEncoder().encode(env.SLACK_SIGNING_SECRET || 'sem-segredo'),
    { name:'HMAC', hash:'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', chave, new TextEncoder().encode(dados));
  return [...new Uint8Array(mac)].map(b => b.toString(16).padStart(2,'0')).join('').slice(0,32);
}
async function assinarEstado(env, org){
  const dados = org + '.' + Date.now();
  return dados + '.' + await _assinar(env, dados);
}
async function lerEstado(env, state){
  const p = String(state || '').split('.');
  if(p.length !== 3) return null;
  /* Reassina o MESMO par org+carimbo que veio. A versão anterior chamava
     assinarEstado() de novo, que gera um carimbo novo — a assinatura era
     sobre outro dado e nunca batia. O fluxo inteiro morria aqui, com
     "link vencido", num link recém-criado. */
  if(await _assinar(env, p[0] + '.' + p[1]) !== p[2]) return null;
  /* Meia hora. Link de instalação que vale pra sempre é link que vaza. */
  if(Date.now() - Number(p[1]) > 30*60*1000) return null;
  return p[0];
}

async function oauthComecar(request, env){
  const url = new URL(request.url);
  const org = url.searchParams.get('org') || env.FOREKASH_ORG_ID;
  if(!env.SLACK_CLIENT_ID)
    return new Response('Falta SLACK_CLIENT_ID no servidor', { status: 500 });
  const destino = new URL('https://slack.com/oauth/v2/authorize');
  destino.searchParams.set('client_id', env.SLACK_CLIENT_ID);
  destino.searchParams.set('scope', SLACK_ESCOPOS);
  destino.searchParams.set('state', await assinarEstado(env, org));
  destino.searchParams.set('redirect_uri', url.origin + '/api/slack/oauth');
  return Response.redirect(destino.toString(), 302);
}

/* O Slack volta aqui com um código de uso único. Trocar por token é a
   única coisa que precisa do client_secret, e ela acontece no servidor. */
async function oauthVoltar(request, env){
  const url = new URL(request.url);
  const erroSlack = url.searchParams.get('error');
  if(erroSlack) return paginaOAuth('O Slack recusou', erroSlack, false);
  const code = url.searchParams.get('code');
  const org = await lerEstado(env, url.searchParams.get('state'));
  if(!code || !org)
    return paginaOAuth('Link inválido ou vencido', 'Volte ao Forekash e clique em Conectar de novo.', false);
  if(!env.SLACK_CLIENT_ID || !env.SLACK_CLIENT_SECRET)
    return paginaOAuth('Servidor sem credencial', 'Falta SLACK_CLIENT_ID/SECRET.', false);

  const r = await fetch('https://slack.com/api/oauth.v2.access', {
    method:'POST',
    headers:{ 'content-type':'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: env.SLACK_CLIENT_ID,
      client_secret: env.SLACK_CLIENT_SECRET, redirect_uri: url.origin + '/api/slack/oauth' })
  });
  const j = await r.json();
  if(!j.ok) return paginaOAuth('Não consegui concluir', j.error || 'erro', false);

  const inst = {
    org, team_id: (j.team && j.team.id) || '',
    team_nome: (j.team && j.team.name) || '',
    bot_token: j.access_token || '',
    bot_user: j.bot_user_id || '',
    escopos: j.scope || '',
    quando: new Date().toISOString()
  };
  if(!inst.team_id || !inst.bot_token) return paginaOAuth('Resposta incompleta do Slack', '', false);
  /* Duas chaves pro mesmo registro: pelo team_id, que é como o evento
     chega; e pela org, que é como a tela pergunta "estou conectado?". */
  await env.SLACK_INSTALLS.put('team:' + inst.team_id, JSON.stringify(inst));
  await env.SLACK_INSTALLS.put('org:' + org, JSON.stringify(inst));
  return paginaOAuth('Conectado', 'O MR KASH já está no ' + (inst.team_nome || 'seu Slack') +
                     '. Pode fechar esta aba.', true);
}

function paginaOAuth(titulo, texto, ok){
  return new Response('<!doctype html><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>' + titulo + '</title>' +
    '<style>body{font-family:-apple-system,system-ui,sans-serif;background:#0B1220;color:#E2E8F0;' +
    'display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px}' +
    'div{max-width:420px;text-align:center}h1{font-size:1.2rem;margin:0 0 8px;' +
    'color:' + (ok ? '#6EE7B7' : '#FCA5A5') + '}p{color:#94A3B8;font-size:.9rem;line-height:1.5;margin:0}</style>' +
    '<div><h1>' + titulo + '</h1><p>' + texto + '</p></div>',
    { status: ok ? 200 : 400, headers:{ 'content-type':'text/html; charset=utf-8' } });
}

/* De qual empresa é esta mensagem. Enquanto só existir a instalação por
   variável de ambiente, cai nela — é o que mantém o Slack de hoje
   funcionando sem reinstalar nada. */
async function orgDoTime(env, teamId){
  if(teamId && env.SLACK_INSTALLS){
    try{
      const raw = await env.SLACK_INSTALLS.get('team:' + teamId);
      if(raw){
        const i = JSON.parse(raw);
        if(i && i.org) return { org: i.org, token: i.bot_token, nome: i.team_nome };
      }
    }catch(_){}
  }
  return { org: env.FOREKASH_ORG_ID, token: env.SLACK_BOT_TOKEN, nome: '' };
}

/* Em vez de passar org e token por vinte assinaturas de função, troca o
   `env` por uma cópia com os dois resolvidos. Tudo que já lia
   `env.FOREKASH_ORG_ID` e `env.SLACK_BOT_TOKEN` passa a falar com a
   empresa certa sem mudar uma linha. */
async function envDoTime(env, teamId){
  const r = await orgDoTime(env, teamId);
  if(r.org === env.FOREKASH_ORG_ID && r.token === env.SLACK_BOT_TOKEN) return env;
  /* ORG_ENV preserva de quem são as variáveis de ambiente, pra que o
     padrão delas não seja herdado por outra empresa. */
  return Object.assign({}, env, { FOREKASH_ORG_ID: r.org, SLACK_BOT_TOKEN: r.token,
                                  ORG_ENV: env.ORG_ENV || env.FOREKASH_ORG_ID });
}

async function instalacaoDaOrg(env, org){
  if(!env.SLACK_INSTALLS) return null;
  try{
    const raw = await env.SLACK_INSTALLS.get('org:' + (org || env.FOREKASH_ORG_ID));
    return raw ? JSON.parse(raw) : null;
  }catch(_){ return null; }
}


/* ── A configuração do Slack mora no Forekash ─────────────────────────
   Canal padrão e quem pode escrever eram variável do Cloudflare: pra
   trocar de canal era preciso editar um arquivo e publicar o Worker.
   Agora ficam num blob como qualquer outro módulo, editável na tela.

   As variáveis continuam valendo como fallback — se o blob não existe ou
   veio quebrado, ele não fica sem canal nenhum.

   O token do Slack NÃO vem pra cá e não vai vir: é credencial do
   workspace inteiro, e blob é coisa que o navegador lê. Segredo continua
   sendo segredo. */
async function cfgSlack(env){
  /* As variáveis de ambiente descrevem UMA empresa — o canal e o id do dono
     da TALLER. Elas só podem valer de padrão pra ela. Sem esta checagem, um
     segundo cliente que instalasse e ainda não tivesse escolhido canal teria
     os avisos dele caindo no canal privado da primeira, e o dono da primeira
     poderia escrever no financeiro da segunda. Multi-empresa não é só rotear
     pelo team_id: é garantir que o padrão de um não vaze pro outro. */
  const ehOrgDoAmbiente = !env.ORG_ENV || env.ORG_ENV === env.FOREKASH_ORG_ID;
  const padrao = ehOrgDoAmbiente ? {
    canal: env.SLACK_CANAL_EQUIPE || '', canalRec: '', cartaoCampos: null,
    quemPode: String(env.MRK_SLACK_USERS || '').split(/[\s,]+/).filter(Boolean),
    liberar: String(env.MRK_SLACK_LIBERAR || ''), avisosLanc: []
  } : { canal: '', canalRec: '', cartaoCampos: null, quemPode: [], liberar: '', avisosLanc: [] };
  try{
    const r = await fetch(env.SUPABASE_URL +
      `/rest/v1/module_blobs?org_id=eq.${env.FOREKASH_ORG_ID}&module=eq.slack_cfg&select=data`,
      { headers: { apikey: env.SUPABASE_SERVICE_KEY,
                   Authorization: 'Bearer ' + env.SUPABASE_SERVICE_KEY } });
    if(!r.ok) return padrao;
    const j = await r.json();
    const d = j[0] && j[0].data;
    if(!d) return padrao;
    return {
      canal: String(d.canal || '').trim() || padrao.canal,
      /* Vazio é intencional: quer dizer "segue o canal padrão". Sem o campo
         aqui o blob guardava a escolha e o Worker nunca a lia — a tela
         diria uma coisa e o cartão cairia em outra. */
      canalRec: String(d.canalRec || '').trim(),
      quemPode: Array.isArray(d.quemPode) && d.quemPode.length ? d.quemPode : padrao.quemPode,
      liberar: typeof d.liberar === 'string' ? d.liberar : padrao.liberar,
      /* Avisos de lançamento: cada empresa escreve os seus. Não há padrão de
         ambiente aqui de propósito — frase e canal de uma não servem pra
         outra, e herdar seria vazamento entre clientes. */
      avisosLanc: Array.isArray(d.avisosLanc) ? d.avisosLanc : [],
      /* Quais campos o cartão mostra. Ausente = o padrão do produto, que é o
         conjunto enxuto. Empresa que quer valor no canal liga aqui. */
      cartaoCampos: (d.cartaoCampos && typeof d.cartaoCampos === 'object') ? d.cartaoCampos : null
    };
  }catch(_){ return padrao; }
}
const podeEscrever = (cfg, quem) => !!quem && cfg.quemPode.includes(quem);

/* O que o MR KASH pode ver quando responde PELO SLACK. Trava ligada por
   padrão: se a variável não existir, ele fica no modo restrito em vez de
   abrir tudo — esquecer de configurar não pode virar vazamento.
   `MRK_SLACK_LIBERAR="pessoa"` solta o individual; `"divida"` solta a dívida;
   `"pessoa divida"` solta as duas. */
function escopoSlack(cfg){
  const livre = String((cfg && cfg.liberar) || '').toLowerCase();
  return { semPessoa: !livre.includes('pessoa'), semDivida: !livre.includes('divida') };
}

/* ══ MANCHETES DE MERCADO ══════════════════════════════════════════════════
   Lista fechada de feeds: o `src` que chega é uma CHAVE, nunca uma URL. Se
   fosse a URL, este endpoint viraria um proxy aberto — qualquer um poderia
   fazer o Worker buscar qualquer endereço e devolver o conteúdo.           */
const FEEDS_MERCADO = {
  /* As chaves são as mesmas de HOME_NEWS_SOURCES no index — se divergirem, o
     select mostra a fonte e o Worker responde "Fonte desconhecida". */
  // Brasil
  'infomoney-mercados': 'https://www.infomoney.com.br/feed/',
  'infomoney-economia': 'https://www.infomoney.com.br/feed/',
  'valor':              'https://pox.globo.com/rss/valor/',
  'folha-mercado':      'https://feeds.folha.uol.com.br/mercado/rss091.xml',
  'estadao-economia':   'https://www.estadao.com.br/arc/outboundfeeds/feeds/rss/sections/economia/?outputType=xml',
  'exame':              'https://exame.com/invest/feed/',
  'braziljournal':      'https://braziljournal.com/categoria/negocios/feed/',
  'neofeed':            'https://neofeed.com.br/feed/',
  'capitalreset':       'https://capitalreset.uol.com.br/feed/',
  'agenciabrasil':      'https://agenciabrasil.ebc.com.br/rss/economia/feed.xml',
  // Global
  /* Al Jazeera saiu: responde 403 pro Worker com qualquer user-agent — é
     bloqueio por IP de datacenter, não por cabeçalho. Reuters e Bloomberg
     fecharam o RSS público. */
  'ft-home':            'https://www.ft.com/markets?format=rss',
  'economist-finance':  'https://www.economist.com/finance-and-economics/rss.xml',
  'wsj-markets':        'https://feeds.a.dj.com/rss/RSSMarketsMain.xml',
  'nyt-business':       'https://rss.nytimes.com/services/xml/rss/nyt/Business.xml',
  'guardian-business':  'https://www.theguardian.com/uk/business/rss',
  'bbc-business':       'https://feeds.bbci.co.uk/news/business/rss.xml',
  'cnbc-world':         'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=15839135',
  'marketwatch':        'https://feeds.content.dowjones.io/public/rss/mw_topstories',
  'nikkei-asia':        'https://asia.nikkei.com/rss/feed/nar',
  'bi-markets':         'https://markets.businessinsider.com/rss/news'
};
function _tagXml(bloco, nome){
  /* CDATA primeiro: metade dos feeds embrulha o título nele, e a regex
     simples devolveria "<![CDATA[..." como se fosse o texto. */
  const cd = new RegExp('<' + nome + '[^>]*>\\s*<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>\\s*</' + nome + '>', 'i').exec(bloco);
  if(cd) return cd[1].trim();
  const m = new RegExp('<' + nome + '[^>]*>([\\s\\S]*?)</' + nome + '>', 'i').exec(bloco);
  return m ? m[1].trim() : '';
}
function _limpaTexto(t){
  return String(t || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"')
    .replace(/&#39;|&apos;/g,"'").replace(/&nbsp;/g,' ').replace(/&amp;/g,'&')
    .replace(/\s+/g,' ').trim();
}
/* A busca do feed vive sozinha porque dois caminhos precisam dela: a lista do
   widget e a leitura do MR KASH. Devolve {items} ou {erro}. */
async function buscarFeed(src){
  const rss = FEEDS_MERCADO[src];
  if(!rss) return { erro:'Fonte desconhecida' };
  const r = await _feedFetch(rss);
  return r;
}
async function noticiasMercado(request, env, ctx){
  const url = new URL(request.url);
  const src = String(url.searchParams.get('src') || '').trim();
  const rss = FEEDS_MERCADO[src];
  const json = (body, status) => new Response(JSON.stringify(body), {
    status: status || 200,
    headers: { 'content-type': 'application/json; charset=utf-8',
               'cache-control': 'public, max-age=300' }
  });
  if(!rss) return json({ status:'erro', mensagem:'Fonte desconhecida' }, 400);
  const out = await _feedFetch(rss);
  if(out.erro) return json({ status:'erro', mensagem: out.erro }, 200);
  return json({ status:'ok', src, items: out.items });
}
async function _feedFetch(rss){
  try{
    const r = await fetch(rss, {
      /* Alguns feeds devolvem 403 pra cliente sem User-Agent. */
      /* UA de navegador de verdade: Al Jazeera devolve 403 pra user-agent de
         robô, mesmo pedindo o XML público. */
      headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                 'accept': 'application/rss+xml, application/xml, text/xml, */*',
                 'accept-language': 'pt-BR,pt;q=0.9,en;q=0.8' },
      cf: { cacheTtl: 300, cacheEverything: true }
    });
    if(!r.ok) return { erro:'A fonte respondeu HTTP ' + r.status };
    /* `r.text()` assume UTF-8. A Folha publica em ISO-8859-1 e o acento vinha
       como "reequil\uFFFDbrio". Lê os bytes e decodifica pelo charset que o
       próprio feed declara — no cabeçalho ou na primeira linha do XML. */
    const buf = await r.arrayBuffer();
    let charset = (/charset=([\w-]+)/i.exec(r.headers.get('content-type') || '') || [])[1];
    if(!charset){
      const inicio = new TextDecoder('utf-8', { fatal:false }).decode(buf.slice(0, 200));
      charset = (/encoding=["']([\w-]+)["']/i.exec(inicio) || [])[1];
    }
    let xml;
    try{ xml = new TextDecoder(charset || 'utf-8').decode(buf); }
    catch(_){ xml = new TextDecoder('utf-8').decode(buf); }
    /* RSS usa <item>, Atom usa <entry>. Os dois aparecem nesta lista. */
    const blocos = xml.match(/<(item|entry)[\s>][\s\S]*?<\/(item|entry)>/gi) || [];
    const itens = [];
    for(const b of blocos){
      const titulo = _limpaTexto(_tagXml(b, 'title'));
      let link = _limpaTexto(_tagXml(b, 'link'));
      if(!link){
        const href = /<link[^>]*href=["\']([^"\']+)["\']/i.exec(b);
        if(href) link = href[1];
      }
      const data = _tagXml(b, 'pubDate') || _tagXml(b, 'published') || _tagXml(b, 'updated');
      if(titulo && link) itens.push({ title: titulo, link, pubDate: _limpaTexto(data) });
      if(itens.length >= 12) break;
    }
    if(!itens.length) return { erro:'A fonte não trouxe manchetes' };
    return { items: itens };
  }catch(e){
    return { erro:(e && e.message) || 'Falha ao buscar a fonte' };
  }
}

/* ═══ SELIC ══════════════════════════════════════════════════════════
   Vinha do navegador direto pro BACEN, sem timeout, sem segunda tentativa e
   sem alternativa: bastava o BCB tossir e o painel mostrava "indisponível".

   Aqui são três camadas:
   1. cascata de séries do SGS — se a meta não vier, a efetiva serve;
   2. o último valor bom guardado no KV, devolvido marcado como `velho`
      quando TODAS as séries falham (número de ontem é melhor que nada);
   3. cache de borda de uma hora, que é mais do que a Selic muda. */
const SELIC_SERIES = [
  { id: 432,  nome: 'meta'    },
  { id: 1178, nome: 'efetiva' },
  { id: 4189, nome: 'acum12m' }
];
const SELIC_KV = 'selic:ultimo';
async function _selicSerie(id){
  try{
    const r = await fetch('https://api.bcb.gov.br/dados/serie/bcdata.sgs.' + id
                          + '/dados/ultimos/1?formato=json',
      { headers: { 'accept':'application/json',
                   /* O BCB responde diferente pra cliente sem user-agent de
                      navegador quando o pedido vem de IP de datacenter. */
                   'user-agent':'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' },
        signal: AbortSignal.timeout(8000),
        /* `cacheTtl` guarda QUALQUER status, inclusive erro — uma falha
           momentânea do BCB ficava grudada por 30 minutos e a série boa
           nunca mais era tentada. Só o 200 entra em cache. */
        cf: { cacheTtlByStatus: { '200-299': 1800, '300-399': 0, '400-599': 0 } } });
    if(!r.ok) return null;
    const arr = await r.json();
    if(!Array.isArray(arr) || !arr.length) return null;
    const v = parseFloat(String(arr[arr.length - 1].valor || '').replace(',', '.'));
    if(!isFinite(v) || v <= 0 || v > 100) return null;
    return { valor: v, data: arr[arr.length - 1].data || '' };
  }catch(_){ return null; }
}
async function selicAtual(request, env){
  const json = (b, cc) => new Response(JSON.stringify(b), {
    headers: { 'content-type':'application/json; charset=utf-8',
               'cache-control': cc || 'public, max-age=3600' } });
  for(const s of SELIC_SERIES){
    const r = await _selicSerie(s.id);
    if(r){
      const out = { status:'ok', valor:r.valor, data:r.data, serie:s.id, fonte:'BACEN · SGS-' + s.id, velho:false };
      /* Guarda o bom pra sobreviver à próxima queda do BCB. */
      try{ if(env.SLACK_INSTALLS) await env.SLACK_INSTALLS.put(SELIC_KV, JSON.stringify({ ...out, ts:Date.now() })); }catch(_){}
      return json(out);
    }
  }
  try{
    if(env.SLACK_INSTALLS){
      const raw = await env.SLACK_INSTALLS.get(SELIC_KV);
      if(raw){
        const velho = JSON.parse(raw);
        velho.velho = true;
        velho.status = 'ok';
        /* Sem cache longo num valor velho: a próxima visita tenta de novo. */
        return json(velho, 'public, max-age=120');
      }
    }
  }catch(_){}
  return json({ status:'erro', mensagem:'BACEN fora do ar e sem valor guardado' }, 'no-store');
}

/* ═══ FITA DE COTAÇÕES ════════════════════════════════════════════════
   Ações e indicadores pro ticker do Início. Fora daqui o que o painel ao
   vivo já mostra — dólar, Selic, IPCA e INPC — pra não repetir o mesmo
   número duas vezes na mesma tela.

   O navegador não busca direto: a API bloqueia por CORS e, de IP
   residencial, devolve 429. Daqui sai com o IP do Worker e cache de borda. */
const FITA = [
  // Brasil
  { s:'^BVSP',    n:'Ibovespa',  g:'br', dec:0 },
  { s:'PETR4.SA', n:'PETR4',     g:'br' },
  { s:'VALE3.SA', n:'VALE3',     g:'br' },
  { s:'ITUB4.SA', n:'ITUB4',     g:'br' },
  { s:'BBDC4.SA', n:'BBDC4',     g:'br' },
  { s:'B3SA3.SA', n:'B3SA3',     g:'br' },
  { s:'WEGE3.SA', n:'WEGE3',     g:'br' },
  // Mundo
  { s:'^GSPC',    n:'S&P 500',   g:'mundo', dec:0 },
  { s:'^IXIC',    n:'Nasdaq',    g:'mundo', dec:0 },
  { s:'^DJI',     n:'Dow Jones', g:'mundo', dec:0 },
  { s:'^N225',    n:'Nikkei',    g:'mundo', dec:0 },
  { s:'^STOXX50E',n:'Euro Stoxx',g:'mundo', dec:0 },
  // Indicadores
  { s:'BTC-USD',  n:'Bitcoin',   g:'ind', dec:0, pre:'US$ ' },
  { s:'CL=F',     n:'Petróleo',  g:'ind', pre:'US$ ' },
  { s:'GC=F',     n:'Ouro',      g:'ind', dec:0, pre:'US$ ' },
  { s:'^TNX',     n:'Treasury 10a', g:'ind', suf:'%' },
  { s:'EURBRL=X', n:'Euro',      g:'ind', pre:'R$ ' }
];
async function _cotacaoUma(it){
  try{
    const r = await fetch('https://query1.finance.yahoo.com/v8/finance/chart/'
                          + encodeURIComponent(it.s) + '?interval=1d&range=1d', {
      headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                 'accept': 'application/json' },
      signal: AbortSignal.timeout(7000),
      cf: { cacheTtl: 120, cacheEverything: true }
    });
    if(!r.ok) return null;
    const j = await r.json();
    const m = ((((j || {}).chart || {}).result || [])[0] || {}).meta;
    if(!m) return null;
    const preco = m.regularMarketPrice;
    /* `previousClose` é o fechamento de ONTEM. `chartPreviousClose` é o
       fechamento anterior à JANELA pedida — com range=5d ele devolvia a
       variação da semana como se fosse do dia, e o Bradesco aparecia com
       -29,97%. Prefere o de ontem; o outro é só rede de segurança. */
    const ant = m.previousClose != null ? m.previousClose
              : (m.chartPreviousClose != null ? m.chartPreviousClose : null);
    if(preco == null) return null;
    const pct = (ant && ant !== 0) ? ((preco - ant) / ant) * 100 : null;
    return { nome: it.n, grupo: it.g, preco, pct, dec: it.dec, pre: it.pre || '', suf: it.suf || '' };
  }catch(_){ return null; }
}
async function cotacoesFita(request, env){
  const todas = await Promise.all(FITA.map(_cotacaoUma));
  const itens = todas.filter(Boolean);
  return new Response(JSON.stringify({
    status: itens.length ? 'ok' : 'erro',
    mensagem: itens.length ? undefined : 'Nenhuma cotação respondeu',
    ts: Date.now(), itens
  }), { headers: { 'content-type':'application/json; charset=utf-8',
                   /* 2 minutos: fita não é pregão em tempo real, e sem isso
                      cada visita dispara 17 buscas externas. */
                   'cache-control':'public, max-age=120' } });
}

/* Abre a matéria e extrai o texto. Sem isso o MR KASH comenta o TÍTULO, que
   é curto e ambíguo de propósito — e ele acabava dizendo "o título não diz
   por quê" o tempo todo, com razão.

   Devolve { texto, chars } ou { erro }. Paywall não é falha: devolve o pouco
   que veio e quem chama decide — dizer "matéria fechada" é melhor que inventar
   o miolo que não foi lido. */
async function buscarMateria(url){
  try{
    const r = await fetch(url, {
      headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                 'accept': 'text/html,application/xhtml+xml',
                 'accept-language': 'pt-BR,pt;q=0.9,en;q=0.8' },
      redirect: 'follow',
      signal: AbortSignal.timeout(9000),
      cf: { cacheTtl: 1800, cacheEverything: true }
    });
    if(!r.ok) return { erro: 'HTTP ' + r.status };
    const ct = r.headers.get('content-type') || '';
    if(ct && !/html|xml|text/i.test(ct)) return { erro: 'não é página' };
    const buf = await r.arrayBuffer();
    let charset = (/charset=([\w-]+)/i.exec(ct) || [])[1];
    if(!charset){
      const ini = new TextDecoder('utf-8', { fatal:false }).decode(buf.slice(0, 1200));
      charset = (/charset=["\']?([\w-]+)/i.exec(ini) || [])[1];
    }
    let html;
    try{ html = new TextDecoder(charset || 'utf-8').decode(buf); }
    catch(_){ html = new TextDecoder('utf-8').decode(buf); }

    /* Fora o que não é matéria. Script e style primeiro, senão o código vira
       "texto" e enche o contexto de JSON de rastreamento. */
    html = html.replace(/<script[\s\S]*?<\/script>/gi, ' ')
               .replace(/<style[\s\S]*?<\/style>/gi, ' ')
               .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
               .replace(/<(nav|header|footer|aside|form|figure)[\s\S]*?<\/\1>/gi, ' ');
    /* Os parágrafos é onde mora a matéria. Duas armadilhas aprendidas no
       Brazil Journal:
       - `<article>` não-guloso casa o PRIMEIRO bloco da página, que costuma
         ser um teaser de barra lateral. Lá eram quatro teasers de ~1,7 kB e
         a matéria de verdade estava fora deles. Então: pega o MAIOR, e só
         confia nele se tiver parágrafo de verdade dentro.
       - parágrafo curto é rótulo, legenda e crédito de foto. Abaixo de 40
         caracteres não entra. */
    const paras = (x) => (x.match(/<p[\s>][\s\S]*?<\/p>/gi) || [])
      .filter(t => t.replace(/<[^>]*>/g, '').trim().length > 40);
    const arts = html.match(/<article[\s\S]*?<\/article>/gi) || [];
    const maior = arts.length ? arts.reduce((a, b) => (b.length > a.length ? b : a)) : '';
    let ps = maior ? paras(maior) : [];
    if(ps.length < 3) ps = paras(html);
    const texto = _limpaTexto(ps.length ? ps.join(' ') : html).slice(0, 4500);
    return { texto, chars: texto.length };
  }catch(e){
    return { erro: (e && e.name === 'TimeoutError') ? 'demorou demais' : ((e && e.message) || 'falhou') };
  }
}

/* Café com o MR KASH: pega as manchetes da fonte escolhida e manda ele ler.
   Sem cache de borda — a leitura é cara e a resposta é a mesma pro dia todo,
   então o cache quem faz é o navegador, por fonte e por dia. */
async function cafeNoticias(request, env){
  const url = new URL(request.url);
  const src = String(url.searchParams.get('src') || '').trim();
  const json = (body, status) => new Response(JSON.stringify(body), {
    status: status || 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control':'no-store' }
  });
  if(!env.ANTHROPIC_API_KEY) return json({ status:'erro', mensagem:'MR KASH sem chave configurada' }, 200);
  const feed = await buscarFeed(src);
  if(feed.erro) return json({ status:'erro', mensagem: feed.erro }, 200);
  /* Oito, não doze: cada uma é uma página inteira baixada e lida. Acima disso
     o tempo de resposta passa do que alguém espera com o modal aberto. */
  const alvo = feed.items.slice(0, 8);
  const materias = await Promise.all(alvo.map(it => buscarMateria(it.link)));
  try{
    const r = await analisarNoticias(env, alvo, String(url.searchParams.get('fonte') || src), materias);
    /* Casa comentário com manchete aqui, no servidor: o front não deve ter
       que adivinhar índice, e item sem par é melhor sumir do que aparecer
       debaixo do título errado. */
    const porIdx = {};
    for(const it of (r.itens || [])) porIdx[parseInt(it.i, 10)] = it;
    const cartas = alvo.map((it, i) => ({
      title: it.title, link: it.link, pubDate: it.pubDate,
      topicos: (porIdx[i + 1] || {}).topicos || [],
      leitura: String((porIdx[i + 1] || {}).leitura || '').trim(),
      toca: !!(porIdx[i + 1] || {}).toca,
      lida: !!(materias[i] && !materias[i].erro && materias[i].chars > 400)
    })).filter(c => (c.topicos && c.topicos.length) || c.leitura);
    if(!cartas.length) throw new Error('A leitura não casou com as manchetes');
    return json({ status:'ok', src, fio: r.fio, cartas });
  }catch(e){
    return json({ status:'erro', mensagem:(e && e.message) || 'Falha na leitura' }, 200);
  }
}

/* Erro do deck não pode ser texto cru: quem abre o link pode ser o sócio,
   não o dono do app. */
function paginaSimples(titulo, texto){
  const e = t => String(t||'').replace(/&/g,'&amp;').replace(/</g,'&lt;');
  return '<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<title>' + e(titulo) + '</title><style>'
    + 'body{background:#060B16;color:#E2E8F0;font-family:system-ui,sans-serif;display:flex;'
    + 'align-items:center;justify-content:center;height:100vh;margin:0;padding:24px;text-align:center}'
    + 'div{max-width:40ch}h1{font-size:1.4rem;margin:0 0 12px}p{color:#94A3B8;line-height:1.55;margin:0;font-size:.92rem}'
    + '</style></head><body><div><h1>' + e(titulo) + '</h1><p>' + e(texto) + '</p></div></body></html>';
}

/* ═══════════════════════════════════════════════════════════════════════
   O app é um arquivo de 9 MB. Revalidar não pode custar 9 MB.
   ═══════════════════════════════════════════════════════════════════════
   `_headers` manda o navegador perguntar em toda abertura — é o que garante
   que uma correção no ar apareça na hora, e a razão de existir o deploy.sh.
   Perguntar deveria ser barato: com um validador, o servidor responde 304
   sem corpo e o navegador reaproveita o que já tem. Só que o Workers Assets
   manda validador para /sw.js e /version.txt e NÃO manda para o index.html,
   e toda abertura rebaixava 2,3 MB comprimidos — 520 ms de TTFB + 1,27 s de
   download, com a primeira pintura em 3,2 s.

   Então o validador sai daqui. Duas descobertas que explicam o formato:

   1. A Cloudflare REMOVE o `etag` que o Worker põe nesta resposta (fraco ou
      forte, testado nos dois) e mantém o `last-modified`. Por isso o
      validador é data, e a conversa é por If-Modified-Since.
   2. O Worker só entra na frente do app com `run_worker_first: true` no
      wrangler.jsonc. Com lista de caminhos, a Cloudflare entregava o "/"
      direto do asset e nada disto rodava.

   A data vem do próprio carimbo do build: o bump.sh escreve
   `forekash-v<segundos>` em version.txt e no index.html, juntos, em todo
   deploy. Mesma versão, mesmo arquivo. Se version.txt não responder ou o
   formato mudar, não inventamos validador e tudo volta ao comportamento
   anterior — baixar de novo, que é correto, só lento.
   ═══════════════════════════════════════════════════════════════════════ */
const CC_APP = 'public, max-age=0, must-revalidate';

async function versaoDoBuild(env, url){
  try{
    const r = await env.ASSETS.fetch(new Request(new URL('/version.txt', url).toString()));
    if(!r || !r.ok) return null;
    const v = (await r.text()).trim();
    return /^[A-Za-z0-9._-]{3,80}$/.test(v) ? v : null;
  }catch(_){ return null; }
}

/* `forekash-v1795027995` → a data daquele deploy. HTTP só carrega segundos
   inteiros, então truncamos aqui e comparamos truncado lá embaixo. */
function dataDoBuild(ver){
  const m = /-v(\d{9,13})$/.exec(ver || '');
  if(!m) return null;
  let n = parseInt(m[1], 10);
  if(!isFinite(n) || n <= 0) return null;
  if(n < 1e12) n *= 1000;                       // segundos → milissegundos
  const t = Math.floor(n / 1000) * 1000;
  const d = new Date(t);
  return isNaN(d.getTime()) ? null : d;
}

async function servirApp(request, env, url){
  if(url.pathname !== '/' && url.pathname !== '/index.html')
    return env.ASSETS.fetch(request);

  const d = dataDoBuild(await versaoDoBuild(env, url));
  if(!d) return env.ASSETS.fetch(request);

  const pedido = Date.parse(request.headers.get('if-modified-since') || '');
  if(!isNaN(pedido) && pedido >= d.getTime()){
    return new Response(null, { status: 304, headers: {
      'last-modified': d.toUTCString(),
      'cache-control': CC_APP,
      'vary': 'Accept-Encoding'
    } });
  }

  const resp = await env.ASSETS.fetch(request);
  if(!resp.ok) return resp;                      // 307 de /index.html → /, por exemplo
  const h = new Headers(resp.headers);
  h.set('last-modified', d.toUTCString());
  h.set('cache-control', CC_APP);
  return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers: h });
}

/* ═══════════════════════════════════════════════════════════════════════
   DOCUMENTO QUE VIRA ANEXO, DE FORA DA ABA
   ═══════════════════════════════════════════════════════════════════════
   Dentro do app o arquivo sobe pro bucket `anexos` com a sessão de quem está
   logado, e a linha guarda só um ponteiro de ~150 bytes. Fora do navegador
   não existe essa sessão — e a saída que sobrava era o modo legado, o PDF em
   base64 dentro da própria linha. O JSON do Extrato já passa de 5 MB; é
   exatamente assim que a cota do localStorage estoura, a gravação inteira é
   recusada e o lançamento some no F5 seguinte.

   Esta rota dá o caminho de fora com o mesmo destino de dentro.

   A trava é um segredo só dela, `FK_INGEST_TOKEN`. Sem ele configurado a rota
   não responde — falha fechada, nunca aberta por esquecimento. Ele autoriza
   escrever no Extrato da casa, então vale o cuidado de uma chave de banco: é
   o único gate, não há sessão de usuário por trás.                          */
function ingestAutorizado(request, env){
  const esperado = String(env.FK_INGEST_TOKEN || '');
  /* Segredo curto não é segredo. Abaixo disto a rota se recusa a existir, em
     vez de aceitar um token que se adivinha. */
  if(esperado.length < 32) return false;
  const veio = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if(veio.length !== esperado.length) return false;
  /* Tempo constante: sair no primeiro byte diferente conta, pra quem mede,
     quantos bytes já estavam certos. */
  let dif = 0;
  for(let i = 0; i < esperado.length; i++) dif |= veio.charCodeAt(i) ^ esperado.charCodeAt(i);
  return dif === 0;
}

const ING_TETO  = 25 * 1024 * 1024;            // mesmo teto do app
// Formatos de documento que a empresa realmente recebe. Office entra porque
// contrato e planilha chegam em .docx/.xlsx; executável e arquivo compactado
// ficam de fora de propósito — anexo aqui é documento, não distribuição.
const ING_TIPOS = new RegExp('^(' + [
  'application/pdf',
  'image/(png|jpeg|gif|webp)',
  'text/(plain|xml|csv)',
  'application/xml',
  'application/msword',
  'application/vnd\\.ms-excel',
  'application/vnd\\.openxmlformats-officedocument\\.wordprocessingml\\.document',
  'application/vnd\\.openxmlformats-officedocument\\.spreadsheetml\\.sheet',
  'application/vnd\\.openxmlformats-officedocument\\.presentationml\\.presentation'
].join('|') + ')$', 'i');
const ING_EV_MAX = 30;                          // mesmo corte do `_EXT_EV_MAX`

/* Mesma normalização do `_fkAnexoSlug` no app: o caminho no bucket é ASCII,
   sem espaço e sem acento, e guarda o fim do nome, que é onde mora o número
   do documento. */
function ingSlug(nome){
  return String(nome || 'arquivo')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9._-]/g, '-').replace(/-+/g, '-').slice(-80);
}

async function anexarDocumento(request, env){
  const org  = env.FOREKASH_ORG_ID;
  const base = { apikey: env.SUPABASE_SERVICE_KEY,
                 Authorization: 'Bearer ' + env.SUPABASE_SERVICE_KEY };
  const ruim = (erro, status) => Response.json({ ok:false, erro }, { status });

  const localId = parseInt(request.headers.get('x-fk-local-id') || '', 10);
  if(!(localId > 0)) return ruim('x-fk-local-id ausente ou inválido', 400);

  const campo = (request.headers.get('x-fk-campo') || 'anexo').toLowerCase();
  if(campo !== 'anexo' && campo !== 'comprovante')
    return ruim('x-fk-campo: use anexo ou comprovante', 400);

  /* O nome vai em cabeçalho percent-encoded, não na query: nome de arquivo
     identifica documento, e query entra em log de servidor. */
  let nome;
  try{ nome = decodeURIComponent(request.headers.get('x-fk-nome') || '').trim() || 'arquivo'; }
  catch(_){ return ruim('x-fk-nome mal codificado', 400); }

  const tipo = (request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if(!ING_TIPOS.test(tipo)) return ruim('tipo não aceito: ' + (tipo || '(vazio)'), 415);

  const bytes = new Uint8Array(await request.arrayBuffer());
  if(!bytes.length)        return ruim('corpo vazio', 400);
  if(bytes.length > ING_TETO) return ruim('arquivo acima de 25 MB', 413);

  /* A LINHA PRIMEIRO. Subir o arquivo pra depois descobrir que o lançamento
     não existe deixa no bucket um órfão que ninguém vai procurar. */
  const rLin = await fetch(env.SUPABASE_URL +
    `/rest/v1/extrato_lancamentos?org_id=eq.${org}&local_id=eq.${localId}&select=metadata,descricao`,
    { headers: base });
  if(!rLin.ok) return ruim('Supabase recusou a leitura: ' + rLin.status, 502);
  const linhas = await rLin.json();
  if(!linhas.length) return ruim('lançamento ' + localId + ' não existe nesta org', 404);

  const caminho = org + '/documento/' + Date.now() + '-' +
                  Math.random().toString(36).slice(2, 8) + '-' + ingSlug(nome);
  const rUp = await fetch(env.SUPABASE_URL + '/storage/v1/object/anexos/' + caminho, {
    method: 'POST',
    headers: Object.assign({ 'content-type': tipo, 'cache-control': '3600' }, base),
    body: bytes
  });
  if(!rUp.ok) return ruim('o bucket recusou: ' + (await rUp.text()).slice(0, 200), 502);

  /* Mesmo objeto que o `fkAnexoIngest` grava no app. `storage:'sb'` é o que
     faz o `fkAnexoUrl` pedir link assinado em vez de procurar `dataUrl`. */
  const ponteiro = { path: caminho, name: nome, type: tipo, size: bytes.length, storage: 'sb' };
  const meta = Object.assign({}, linhas[0].metadata || {});
  /* Lançamento antigo guarda um objeto único em vez de lista — mesma
     armadilha que o painel de anexos do app já trata. */
  const lista = Array.isArray(meta[campo]) ? meta[campo].slice()
              : (meta[campo] ? [meta[campo]] : []);
  lista.push(ponteiro);
  meta[campo] = lista;
  meta.eventos = (Array.isArray(meta.eventos) ? meta.eventos : []).concat([{
    a: 1, t: new Date().toISOString(),
    d: (campo === 'comprovante' ? 'Comprovante anexado' : 'Documento anexado') + ' · ' + nome
  }]).slice(-ING_EV_MAX);

  const rPat = await fetch(env.SUPABASE_URL +
    `/rest/v1/extrato_lancamentos?org_id=eq.${org}&local_id=eq.${localId}`, {
      method: 'PATCH',
      headers: Object.assign({ 'content-type':'application/json', Prefer:'return=minimal' }, base),
      body: JSON.stringify({ metadata: meta })
    });
  if(!rPat.ok) return ruim('Supabase recusou a gravação: ' + (await rPat.text()).slice(0, 200), 502);

  return Response.json({ ok:true, localId, campo, anexo: ponteiro, anexosNaLinha: lista.length });
}

/* EXTRATO BANCÁRIO PRA ABA CONTADOR.

   Não dá pra reaproveitar o `anexarDocumento`: lá o arquivo pendura num
   lançamento e cai em `{org}/documento/`. Extrato não pertence a lançamento
   nenhum — ele pertence a um MÊS e a uma CONTA, mora em
   `{org}/extrato/{ym}/` e se registra no blob `contador`, em `extratos[ym]`,
   que é de onde a aba monta a lista que vai pro contador.

   O `tipo` do OFX fica vazio de propósito: é assim que estão os registros
   que vieram da migração do Notion, e a aba usa esse campo pra decidir se
   abre no navegador ou só baixa. OFX não se abre, se baixa. */
async function anexarExtratoContador(request, env){
  const org  = env.FOREKASH_ORG_ID;
  const base = { apikey: env.SUPABASE_SERVICE_KEY,
                 Authorization: 'Bearer ' + env.SUPABASE_SERVICE_KEY };
  const ruim = (erro, status) => Response.json({ ok:false, erro }, { status });

  const ym = (request.headers.get('x-fk-ym') || '').trim();
  if(!/^\d{4}-\d{2}$/.test(ym)) return ruim('x-fk-ym: use AAAA-MM', 400);

  let nome;
  try{ nome = decodeURIComponent(request.headers.get('x-fk-nome') || '').trim(); }
  catch(_){ return ruim('x-fk-nome mal codificado', 400); }
  if(!nome) return ruim('x-fk-nome ausente', 400);

  let banco;
  try{ banco = decodeURIComponent(request.headers.get('x-fk-banco') || '').trim(); }
  catch(_){ return ruim('x-fk-banco mal codificado', 400); }
  if(!banco) return ruim('x-fk-banco ausente (rótulo da conta)', 400);

  const contaId = (request.headers.get('x-fk-conta-id') || '').trim();
  if(!/^\d+$/.test(contaId)) return ruim('x-fk-conta-id ausente ou inválido', 400);

  const tipo = (request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if(!ING_TIPOS.test(tipo)) return ruim('tipo não aceito: ' + (tipo || '(vazio)'), 415);

  const bytes = new Uint8Array(await request.arrayBuffer());
  if(!bytes.length)           return ruim('corpo vazio', 400);
  if(bytes.length > ING_TETO) return ruim('arquivo acima de 25 MB', 413);

  /* O BLOB PRIMEIRO, como no `anexarDocumento`: subir o arquivo pra depois
     descobrir que o blob não existe deixa órfão no bucket. */
  const rBlob = await fetch(env.SUPABASE_URL +
    `/rest/v1/module_blobs?org_id=eq.${org}&module=eq.contador&select=data`, { headers: base });
  if(!rBlob.ok) return ruim('Supabase recusou a leitura do contador: ' + rBlob.status, 502);
  const linhas = await rBlob.json();
  const dados  = (linhas[0] && linhas[0].data) || {};

  const caminho = org + '/extrato/' + ym + '/' + Date.now() + '-' +
                  Math.random().toString(36).slice(2, 8) + '-' + ingSlug(nome);
  const rUp = await fetch(env.SUPABASE_URL + '/storage/v1/object/anexos/' + caminho, {
    method: 'POST',
    headers: Object.assign({ 'content-type': tipo, 'cache-control': '3600' }, base),
    body: bytes
  });
  if(!rUp.ok) return ruim('o bucket recusou: ' + (await rUp.text()).slice(0, 200), 502);

  const registro = {
    em: new Date().toISOString().slice(0, 10),
    nome, path: caminho,
    tipo: /\.ofx$/i.test(nome) ? '' : tipo,
    banco, origem: 'api', contaId,
    dataUrl: null, tamanho: bytes.length,
    contaDetectada: true
  };

  const extratos = Object.assign({}, dados.extratos || {});
  const doMes = Array.isArray(extratos[ym]) ? extratos[ym].slice() : [];
  /* Mesmo nome no mesmo mês é reenvio, não segundo documento: troca o
     registro em vez de empilhar dois que o contador teria que desempatar. */
  const iguais = doMes.findIndex(x => x && x.nome === nome);
  if(iguais >= 0) doMes[iguais] = registro; else doMes.push(registro);
  extratos[ym] = doMes;

  const rPut = await fetch(env.SUPABASE_URL + '/rest/v1/module_blobs?on_conflict=org_id,module', {
    method: 'POST',
    headers: Object.assign({ 'content-type':'application/json',
                             Prefer:'resolution=merge-duplicates' }, base),
    body: JSON.stringify({ org_id: org, module: 'contador',
                           data: Object.assign({}, dados, { extratos }) })
  });
  if(!rPut.ok) return ruim('Supabase recusou a gravação: ' + (await rPut.text()).slice(0, 200), 502);

  return Response.json({ ok:true, ym, extrato: registro, noMes: doMes.length,
                         substituiu: iguais >= 0 });
}

export default {
  async fetch(request, env, ctx){
    const url = new URL(request.url);

    /* O DECK AO VIVO. Precisa vir antes do despacho pro SPA: tudo que não é
       /api/ cai no ASSETS, e /deck sumiria dentro do index.html — a mesma
       armadilha que já engoliu /api uma vez. */
    if(url.pathname === '/deck' || url.pathname.startsWith('/deck/')){
      const periodo = (url.pathname.startsWith('/deck/')
        ? url.pathname.slice(6) : (url.searchParams.get('p') || '')).toUpperCase();
      const tok = url.searchParams.get('t') || '';
      /* Trimestre e semestre entram aqui também — o token é assinado sobre a
         string do período, então ela tem que ser a MESMA dos dois lados. */
      if(!/^\d{4}(-\d{2}|-[TS]\d)?$/.test(periodo))
        return new Response('período inválido', { status: 400 });
      if(!await conferirDeck(env, periodo, tok))
        return new Response(paginaSimples('Link expirado ou inválido',
          'Peça um link novo no Forekash — eles valem 30 dias de propósito, porque carregam o número da empresa.'),
          { status: 403, headers:{ 'content-type':'text/html; charset=utf-8' } });
      try{
        const d = await montarDeck(env, periodo);
        let leitura = null;
        try{ leitura = await narrarDeck(env, d); }catch(_){}
        return new Response(renderDeck(d, leitura, url.searchParams.get('tema')), { headers:{
          'content-type':'text/html; charset=utf-8',
          /* Nunca cacheia: o valor do deck é justamente ser o número de agora. */
          'cache-control':'no-store, must-revalidate',
          'referrer-policy':'no-referrer' } });
      }catch(e){
        return new Response(paginaSimples('Não deu pra montar agora',
          String((e && e.message) || e).slice(0,200)),
          { status: 500, headers:{ 'content-type':'text/html; charset=utf-8' } });
      }
    }

    if(!url.pathname.startsWith('/api/')){
      /* O app é a página principal: se o atalho do etag falhar por qualquer
         motivo, serve o arquivo do jeito de sempre em vez de derrubar o site. */
      try{ return await servirApp(request, env, url); }
      catch(_){ return env.ASSETS.fetch(request); }
    }

    /* Manchetes de mercado · o navegador não busca RSS sozinho (CORS), e a
       ponte que usávamos (api.rss2json.com) passou a responder com a tela de
       desafio da Cloudflare: HTML onde o app esperava JSON, e o widget
       mostrava "Unexpected token '<'". Serviço grátis de terceiro some sem
       avisar; aqui dentro não some.

       O Worker busca o XML (servidor não tem CORS), extrai título, link e
       data, e devolve JSON. Nada do cliente entra na requisição — a lista de
       feeds é fixa aqui, então ninguém usa isto como proxy pra outra coisa. */
    /* ── Extrato de fora da aba ──────────────────────────────────────
       Criar o lançamento e pendurar o documento nele, sem navegador. A
       trava é o `FK_INGEST_TOKEN`; sem ele as duas respondem 401 e pronto.

       Ficam ANTES das rotas de sessão porque não usam sessão nenhuma: quem
       chama aqui é uma máquina, não uma aba logada. */
    if(url.pathname === '/api/extrato/lancamento' && request.method === 'POST'){
      if(!ingestAutorizado(request, env))
        return Response.json({ ok:false, erro:'não autorizado' }, { status:401 });
      let corpo;
      try{ corpo = await request.json(); }
      catch(_){ return Response.json({ ok:false, erro:'corpo inválido' }, { status:400 }); }
      /* Conferência antes de gravar: lançamento sem data, sem valor ou sem
         descrição entra no Extrato como linha que ninguém reconhece depois. */
      if(!/^\d{4}-\d{2}-\d{2}$/.test(String(corpo.data || '')))
        return Response.json({ ok:false, erro:'data obrigatória, no formato AAAA-MM-DD' }, { status:400 });
      if(corpo.dataVencimento && !/^\d{4}-\d{2}-\d{2}$/.test(String(corpo.dataVencimento)))
        return Response.json({ ok:false, erro:'dataVencimento no formato AAAA-MM-DD' }, { status:400 });
      if(!(Math.abs(Number(corpo.valor)) > 0))
        return Response.json({ ok:false, erro:'valor obrigatório e diferente de zero' }, { status:400 });
      if(!String(corpo.descricao || '').trim())
        return Response.json({ ok:false, erro:'descrição obrigatória' }, { status:400 });
      try{
        const l = await criarLancamento(env, corpo, corpo.criadoPor || 'api');
        return Response.json({ ok:true, localId: l.local_id, lancamento: l });
      }catch(e){
        return Response.json({ ok:false, erro: String(e && e.message || e).slice(0,200) }, { status:502 });
      }
    }
    if(url.pathname === '/api/extrato/anexo' && request.method === 'POST'){
      if(!ingestAutorizado(request, env))
        return Response.json({ ok:false, erro:'não autorizado' }, { status:401 });
      return anexarDocumento(request, env);
    }
    if(url.pathname === '/api/contador/extrato' && request.method === 'POST'){
      if(!ingestAutorizado(request, env))
        return Response.json({ ok:false, erro:'não autorizado' }, { status:401 });
      return anexarExtratoContador(request, env);
    }

    if(url.pathname === '/api/noticias') return noticiasMercado(request, env, ctx);
    if(url.pathname === '/api/noticias/cafe') return cafeNoticias(request, env);
    if(url.pathname === '/api/cotacoes') return cotacoesFita(request, env);
    if(url.pathname === '/api/selic') return selicAtual(request, env);

    if(url.pathname === '/api/slack/events' && request.method === 'POST')
      return eventosSlack(request, env, ctx);
    if(url.pathname === '/api/slack/comando' && request.method === 'POST')
      return comandoSlack(request, env, ctx);
    if(url.pathname === '/api/slack/interativo' && request.method === 'POST')
      return interativoSlack(request, env, ctx);
    if(url.pathname === '/api/mrkash/aviso-agora' && request.method === 'POST')
      return avisoAgora(request, env);
    /* O app pede a passada de UM lançamento assim que a nota muda de
       estado, em vez de esperar o cron. Ver acompanharReceitas. */
    if(url.pathname === '/api/slack/avisar-lancamento' && request.method === 'POST')
      return avisarLancamentoAgora(request, env);
    /* Só pra conferir que o Worker está no ar sem falar com o Slack.
       Não devolve número nenhum: é diagnóstico de encanamento.

       Com ?teste=1 ele tenta LER o banco e diz se conseguiu. Existe porque
       descobrir que uma chave foi colada errada pelo erro que aparece no
       Slack custa uma ida e volta inteira a cada tentativa — e chave longa
       colada em campo de painel erra com frequência. Devolve "ok" ou o
       motivo, nunca dado financeiro. */
    if(url.pathname === '/api/mrkash/ping'){
      const cfg = await cfgSlack(env);
      /* O básico é aberto porque a tela consulta antes de ter sessão e
         porque "as chaves existem?" não diz nada de ninguém. O detalhe NÃO:
         id de canal, id de quem pode escrever e um pedaço de um fato da
         memória são coisa da casa, e este endereço está na internet aberta.
         Antes isso saía pra qualquer um com a URL. */
      const r = { ok: true, cron: !!cfg.canal,
                  modelo: env.MRK_MODEL || 'claude-opus-5-5',
                  temChaves: {
                    anthropic: !!env.ANTHROPIC_API_KEY, supabase: !!env.SUPABASE_SERVICE_KEY,
                    slackBot: !!env.SLACK_BOT_TOKEN, slackAssinatura: !!env.SLACK_SIGNING_SECRET
                  } };
      /* "O token tem permissão de listar canal?" não diz nada da empresa —
         responde 'ok' ou 'missing_scope'. Fica aberto porque é justamente a
         pergunta de quem ainda não conseguiu entrar na tela. */
      if(url.searchParams.get('teste')){
        /* Quais módulos de configuração existem MESMO na nuvem. A tela
           precisa disso pra não jurar que está tudo salvo quando o que ela
           mostra veio só do cache do navegador. */
        try{
          const q = await fetch(env.SUPABASE_URL +
            `/rest/v1/module_blobs?org_id=eq.${env.FOREKASH_ORG_ID}&select=module`,
            { headers: { apikey: env.SUPABASE_SERVICE_KEY,
                         Authorization: 'Bearer ' + env.SUPABASE_SERVICE_KEY } });
          /* A lista inteira, só os NOMES. É o que permite auditar de fora
             se "tudo na nuvem" é verdade — conferir três módulos escolhidos
             a dedo respondia sempre que sim. Nome de módulo não diz nada
             sobre o conteúdo nem sobre a empresa. */
          const mods = q.ok ? (await q.json()).map(x => x.module).sort() : [];
          r.naNuvem = mods;
          r.quantos = mods.length;
        }catch(_){}
      }
      if(url.searchParams.get('teste') && env.SLACK_BOT_TOKEN){
        try{
          const q = await fetch('https://slack.com/api/users.conversations?limit=1', {
            headers: { Authorization: 'Bearer ' + env.SLACK_BOT_TOKEN } });
          const j = await q.json();
          /* O cabeçalho diz os escopos que ESTE token tem. Conferir contra a
             lista do que o MR KASH usa é mais honesto que testar uma chamada
             só: "ok" num endpoint não diz nada sobre os outros, e foi o que
             fez a tela afirmar que estava tudo certo enquanto as reações
             ainda não tinham permissão. */
          const tem = String(q.headers.get('x-oauth-scopes') || '')
            .split(',').map(x => x.trim()).filter(Boolean);
          /* Deriva da MESMA lista que o OAuth pede. Antes era uma tabela à
             parte, e ela já estava incompleta: não conferia im:read,
             im:write nem im:history — o app podia estar sem eles e o
             diagnóstico dizia "ok". */
          const falta = SLACK_PERMISSOES.map(x => x.escopo).filter(k => !tem.includes(k));
          r.escopos = falta.length ? 'falta' : 'ok';
          if(falta.length) r.faltaEscopo = falta.map(k => {
            const p = SLACK_PERMISSOES.find(x => x.escopo === k);
            return k + ' (' + (p ? p.pra : '') + ')';
          });
          if(!j.ok) r.slackDisse = j.error || 'recusou';
        }catch(e){ r.escopos = 'erro: ' + (e && e.message || 'falhou'); }
      }
      if(url.searchParams.get('teste') && await sessaoValida(request, env)){
        r.canal = cfg.canal;

        try{
          const q = await fetch(env.SUPABASE_URL + '/rest/v1/module_blobs?select=module&limit=1',
            { headers: { apikey: env.SUPABASE_SERVICE_KEY,
                         Authorization: 'Bearer ' + env.SUPABASE_SERVICE_KEY } });
          r.supabase = q.ok ? 'ok' : ('erro ' + q.status + ': ' + (await q.text()).slice(0,120));
        }catch(e){ r.supabase = 'erro: ' + (e && e.message || 'falhou'); }
        /* Quantos fatos ele já guardou. Serve pra responder "ensinei e não
           pegou?" sem precisar abrir o Supabase nem o Forekash. */
        try{
          const q = await fetch(env.SUPABASE_URL +
            `/rest/v1/module_blobs?org_id=eq.${env.FOREKASH_ORG_ID}&module=eq.mrk_memoria&select=data`,
            { headers: { apikey: env.SUPABASE_SERVICE_KEY,
                         Authorization: 'Bearer ' + env.SUPABASE_SERVICE_KEY } });
          const j = q.ok ? await q.json() : [];
          const lista = (j[0] && j[0].data && j[0].data.lista) || [];
          r.memoria = { fatos: lista.length,
                        ultimo: lista.length ? String(lista[lista.length-1].fato).slice(0,80) : null };
        }catch(e){ r.memoria = 'erro: ' + (e && e.message || 'falhou'); }
        r.quemPodeEnsinar = cfg.quemPode;
      }
      return Response.json(r);
    }
    /* Lista os canais pra escolher na tela do Forekash. Só os que o MR KASH
       já é membro: postar num canal onde ele não entrou falha com
       not_in_channel, e oferecer na lista o que não funciona é pior que não
       oferecer. */
    /* Instalação por OAuth: o "Conectar ao Slack" da tela aponta pra cá. */
    /* Documentação, não segredo: é a mesma lista que o botão de conectar
       manda pro Slack. Fica aberta pra tela poder explicar ANTES de conectar
       o que vai ser pedido — ninguém devia descobrir isso na tela de
       autorização do Slack. */
    if(url.pathname === '/api/slack/permissoes')
      return Response.json({ permissoes: SLACK_PERMISSOES, escopos: SLACK_ESCOPOS },
        { headers: { 'cache-control': 'public, max-age=3600' } });
    if(url.pathname === '/api/slack/oauth/start') return oauthComecar(request, env);
    if(url.pathname === '/api/slack/oauth')       return oauthVoltar(request, env);
    if(url.pathname === '/api/slack/instalacao'){
      if(!await sessaoValida(request, env))
        return Response.json({ ok:false, erro:'sem sessão' }, { status: 401 });
      const i = await instalacaoDaOrg(env, new URL(request.url).searchParams.get('org'));
      /* Nunca devolve o token — só se existe e de qual workspace. */
      return Response.json({ ok:true, conectado: !!i,
        workspace: (i && i.team_nome) || '', quando: (i && i.quando) || '',
        porOAuth: !!i, porVariavel: !i && !!env.SLACK_BOT_TOKEN });
    }

    if(url.pathname === '/api/mrkash/canais') return canaisSlack(request, env);
    /* Quem está no workspace, pra escolher na tela quem pode escrever pelo
       Slack em vez de colar id na mão. */
    if(url.pathname === '/api/mrkash/pessoas') return pessoasSlack(request, env);
    /* Quem confirmou, pra tela do Forekash mostrar no card do aviso. */
    if(url.pathname === '/api/mrkash/limpar-testes') return limparTestes(request, env);
    if(url.pathname === '/api/acesso/listar')   return acessoListar(request, env);
    if(url.pathname === '/api/acesso/convidar' && request.method === 'POST') return acessoConvidar(request, env);
    if(url.pathname === '/api/acesso/revogar'  && request.method === 'POST') return acessoRevogar(request, env);
    /* O copiloto da tela. Recebe os SINAIS que o navegador já calculou — o
       Worker não vai no banco buscar nada aqui de propósito: quem tem os
       números na mão é a tela, e mandar o modelo recalcular seria duas
       verdades pro mesmo fato. Exige sessão porque o corpo é o retrato
       financeiro da empresa. */
    if(url.pathname === '/api/mrkash/copiloto' && request.method === 'POST'){
      if(!await sessaoValida(request, env))
        return Response.json({ ok:false, erro:'sem sessão' }, { status: 401 });
      if(!env.ANTHROPIC_API_KEY)
        return Response.json({ ok:false, erro:'sem chave da Anthropic' }, { status: 503 });
      let corpo;
      try{ corpo = await request.json(); }catch(_){ return Response.json({ ok:false, erro:'corpo inválido' }, { status: 400 }); }
      try{
        const d = await copilotar(env, corpo.sinais || {}, corpo.acoes || []);
        return Response.json({ ok:true, itens: d.itens });
      }catch(e){
        return Response.json({ ok:false, erro: String(e && e.message || e).slice(0,200) }, { status: 502 });
      }
    }

    /* A leitura do Diagnóstico. Mesma regra do copiloto: os indicadores vêm
       prontos da tela e ele só interpreta. */
    if(url.pathname === '/api/mrkash/diagnostico' && request.method === 'POST'){
      if(!await sessaoValida(request, env))
        return Response.json({ ok:false, erro:'sem sessão' }, { status: 401 });
      if(!env.ANTHROPIC_API_KEY)
        return Response.json({ ok:false, erro:'sem chave da Anthropic' }, { status: 503 });
      let corpo;
      try{ corpo = await request.json(); }catch(_){ return Response.json({ ok:false, erro:'corpo inválido' }, { status: 400 }); }
      try{
        const d = await lerDiagnostico(env, corpo.ind || {}, corpo.alertas || []);
        return Response.json({ ok:true, leitura: d });
      }catch(e){
        return Response.json({ ok:false, erro: String(e && e.message || e).slice(0,200) }, { status: 502 });
      }
    }

    /* A leitura do balanço. Mesma regra das outras: os números vêm prontos
       da tela e ele só interpreta. */
    if(url.pathname === '/api/mrkash/patrimonio' && request.method === 'POST'){
      if(!await sessaoValida(request, env))
        return Response.json({ ok:false, erro:'sem sessão' }, { status: 401 });
      if(!env.ANTHROPIC_API_KEY)
        return Response.json({ ok:false, erro:'sem chave da Anthropic' }, { status: 503 });
      let corpo;
      try{ corpo = await request.json(); }catch(_){ return Response.json({ ok:false, erro:'corpo inválido' }, { status: 400 }); }
      try{
        const d = await lerPatrimonio(env, corpo.bal || {}, corpo.ind || {}, corpo.serie || []);
        return Response.json({ ok:true, leitura: d });
      }catch(e){
        return Response.json({ ok:false, erro: String(e && e.message || e).slice(0,200) }, { status: 502 });
      }
    }

    /* Gera o link assinado. Exige sessão: quem pede é o dono dos números.
       Depois disso o link anda sozinho — é o que permite mandar pro sócio. */
    if(url.pathname === '/api/deck/link'){
      if(!await sessaoValida(request, env))
        return Response.json({ ok:false, erro:'sem sessão' }, { status: 401 });
      const periodo = (url.searchParams.get('p') || '').toUpperCase();
      if(!/^\d{4}(-\d{2}|-[TS]\d)?$/i.test(periodo))
        return Response.json({ ok:false, erro:'período inválido' }, { status: 400 });
      const dias = Math.min(90, Math.max(1, parseInt(url.searchParams.get('dias') || '30', 10)));
      const t = await assinarDeck(env, periodo, dias);
      const tema = (url.searchParams.get('tema') || '').replace(/[^a-z]/g, '');
      return Response.json({ ok:true,
        url: url.origin + '/deck/' + periodo + '?t=' + t + (tema ? '&tema=' + tema : ''),
        expiraEm: new Date(Number(t.split('.')[0])).toISOString() });
    }

    /* Quais temas existem — a lista mora no deck.js, não duplicada na tela. */
    if(url.pathname === '/api/deck/temas'){
      return Response.json({ ok:true, temas: listaTemas() });
    }

    /* Os números crus do mesmo motor do deck. Existe pra que o .pptx seja uma
       SEGUNDA SAÍDA da mesma conta, e não uma segunda conta: quando o arquivo
       e o link divergem num número, a empresa para de confiar nos dois. Por
       isso o navegador não recalcula nada — ele só desenha o que vem daqui. */
    if(url.pathname === '/api/deck/dados'){
      if(!await sessaoValida(request, env))
        return Response.json({ ok:false, erro:'sem sessão' }, { status: 401 });
      const periodo = (url.searchParams.get('p') || '').toUpperCase();
      if(!/^\d{4}(-\d{2}|-[TS]\d)?$/i.test(periodo))
        return Response.json({ ok:false, erro:'período inválido' }, { status: 400 });
      const dados = await montarDeck(env, periodo);
      let leitura = null;
      if(url.searchParams.get('ia') === '1'){
        try{ leitura = await narrarDeck(env, dados); }catch(e){ leitura = null; }
      }
      return Response.json({ ok:true, dados, leitura },
                           { headers:{ 'Cache-Control':'no-store' } });
    }

    if(url.pathname === '/api/mrkash/confirmacoes'){
      if(!await sessaoValida(request, env))
        return Response.json({ ok:false, erro:'sem sessão' }, { status: 401 });
      return Response.json({ ok:true, confirmacoes: await quemConfirmou(env) });
    }

    return new Response('não existe', { status: 404 });
  },

  async scheduled(event, env, ctx){
    ctx.waitUntil(avisosDeTodos(env).catch(e => console.error('aviso mensal:', e && e.message)));
    /* Separado dos avisos de propósito: um lembrete que falhe não pode
       calar o acompanhamento das receitas, nem o contrário. */
    ctx.waitUntil(trilhasDeTodos(env).catch(e => console.error('trilha:', e && e.message)));
  }
};

// ── Interação ───────────────────────────────────────────────────────────
async function eventosSlack(request, env, ctx){
  const corpo = await request.text();
  const assinado = await assinaturaValida(env, request.headers.get('x-slack-signature'),
                                          request.headers.get('x-slack-request-timestamp'), corpo);
  if(!assinado) return new Response('assinatura inválida', { status: 401 });
  const ev = JSON.parse(corpo);
  if(ev.type === 'url_verification') return ok(ev.challenge);   // handshake da instalação

  /* De qual empresa é esta mensagem. Tudo abaixo usa o env resolvido — é
     o que impede o aviso de um cliente cair no canal do outro. */
  env = await envDoTime(env, ev.team_id || (ev.authorizations && ev.authorizations[0] && ev.authorizations[0].team_id));

  const m = ev.event || {};
  if(m.bot_id || m.subtype) return ok();          // não responde a si mesmo nem a edição

  /* Nada de DM. Conversa sobre o dinheiro da empresa fica no canal, onde
     tem testemunha e histórico — no privado ninguém sabe o que foi
     perguntado nem o que foi respondido. Quem chamar na DM leva um recado
     curto e nenhum número. */
  if(m.type === 'message' && m.channel_type === 'im'){
    ctx.waitUntil(postar(env, m.channel,
      'No privado eu não falo de número. Me chama no canal.').catch(() => {}));
    return ok();
  }
  if(m.type !== 'app_mention') return ok();

  /* O Slack reenvia se não receber 200 em 3 segundos, e o modelo pensa mais
     que isso. Responde já e manda a resposta depois. */
  ctx.waitUntil(responder(env, m).catch(async e => {
    console.error('responder:', e && e.message);
    try{ await postar(env, m.channel, 'Deu ruim aqui: ' + (e && e.message || 'erro'),
                      { thread_ts: m.thread_ts || m.ts }); }catch(_){}
  }));
  return ok();
}

async function comandoSlack(request, env, ctx){
  const corpo = await request.text();
  const assinado = await assinaturaValida(env, request.headers.get('x-slack-signature'),
                                          request.headers.get('x-slack-request-timestamp'), corpo);
  if(!assinado) return new Response('assinatura inválida', { status: 401 });
  const p = new URLSearchParams(corpo);
  env = await envDoTime(env, p.get('team_id'));
  const user = p.get('user_id');
  let texto = (p.get('text') || '').trim();

  /* `/grafico` é comando próprio, não um argumento escondido dentro de
     `/mrkash`. Enterrado lá, ninguém descobre que existe; como comando, o
     autocomplete do Slack mostra as opções enquanto a pessoa digita.
     Os dois caem aqui — o que muda é só o prefixo. */
  if((p.get('command') || '').replace('/','') === 'grafico') texto = 'grafico ' + texto;

  if(!texto)
    return Response.json({ response_type: 'ephemeral', text: 'Pergunta alguma coisa.' });

  const cfg = await cfgSlack(env);

  /* Gatilho manual dos avisos. Existe porque o automático só dispara no dia
     marcado, e descobrir daqui a uma semana que a postagem no canal falha é
     tarde demais. Também serve no dia a dia: dá pra repetir um lembrete sem
     esperar o mês virar.

     Vai pra lista, não pro público: perguntar é livre, mas disparar mensagem
     no canal da empresa inteira em nome do MR KASH, não. */
  /* `/mrkash grafico` sem nada lista o que existe, com botão. Com o nome,
     desenha direto. Ler é livre, então gráfico também é — o recorte de folha
     e dívida vale aqui igual ao das respostas. */
  if(/^(gr[áa]fico|graf)\b/i.test(texto)){
    const qual = texto.replace(/^(gr[áa]fico|graf)\s*/i, '').trim().toLowerCase();
    const achado = GRAFICOS.find(g => qual && (g.id === qual || g.titulo.toLowerCase().includes(qual)));
    if(!achado){
      return Response.json({ response_type:'ephemeral', text:'Qual deles?', blocks: [
        { type:'section', text:{ type:'mrkdwn', text:'*Qual deles?*' } },
        { type:'actions', block_id:'grafico', elements: GRAFICOS.map(g => ({
            type:'button', action_id:'graf:' + g.id, value:g.id,
            text:{ type:'plain_text', text:g.titulo } })) },
        { type:'context', elements:[{ type:'mrkdwn',
            text:'Ou direto: ' + GRAFICOS.map(g => '`/grafico ' + g.id + '`').join(' · ') }] }
      ]});
    }
    ctx.waitUntil((async () => {
      let txt, deu = true;
      try{ txt = montarGrafico(await carregar(env), achado.id, escopoSlack(cfg)); }
      catch(e){ txt = 'Não desenhei: ' + (e && e.message || 'erro'); deu = false; }
      /* O GRÁFICO NASCE SEU, NÃO DO CANAL.

         Antes ia direto pra todo mundo. Gráfico é recorte de dinheiro da
         empresa e quem pediu nem sempre quer publicar — e, quando quer, o
         botão está ali. Decidir por ele era tirar uma escolha que custa um
         clique e não tem volta depois de postada. */
      const corpo = deu
        ? { response_type:'ephemeral', replace_original:true, text: txt,
            blocks: blocosComPublicar(txt, await guardarParaPublicar(env, txt)) }
        : { response_type:'ephemeral', replace_original:true, text: txt };
      await fetch(p.get('response_url'), { method:'POST',
        headers:{'content-type':'application/json'}, body: JSON.stringify(corpo) });
    })());
    return Response.json({ response_type:'ephemeral', text:'Desenhando...' });
  }

  const teste = /^(testar|aviso|avisar)\b/i.exec(texto);
  if(teste){
    if(!podeEscrever(cfg, user))
      return Response.json({ response_type:'ephemeral',
        text:'Disparar aviso no canal não é pra ti.\n_(teu id é `' + user + '`)_' });
    const qual = texto.replace(/^(testar|aviso|avisar)\s*/i, '').trim().toLowerCase();
    const canal = cfg.canal;
    if(!canal) return Response.json({ response_type:'ephemeral', text:'SLACK_CANAL_EQUIPE não configurado.' });
    ctx.waitUntil((async () => {
      let msg;
      try{
        /* Agora os avisos são uma lista editável, então `/mrkash testar`
           acha pelo título em vez de escolher entre dois textos fixos. */
        const lista = await listaDeAvisos(env);
        const alvo = qual
          ? lista.find(a => String(a.titulo || '').toLowerCase().includes(qual) ||
                            String(a.texto  || '').toLowerCase().includes(qual))
          : lista.find(a => a.ativo !== false);
        if(!alvo){
          msg = lista.length
            ? 'Não achei esse aviso. Tem: ' + lista.map(a => '"' + (a.titulo||'?') + '"').join(', ')
            : 'Não tem aviso cadastrado. Cria em Configurações › Avisos no Slack.';
        } else {
          /* Este caminho também esquecia o ✅. Três lugares postam aviso —
             cron, botão da tela e /mrkash testar — e cada um que esquece
             vira um "não funciona" que parece defeito da reação. */
          const rr = await postar(env, alvo.canal || canal,
                                  avisoResolve(alvo.texto, agoraSP(), alvo));
          if(rr && rr.ts)
            await gravarDisparo(env, alvo.id, 'teste-' + Date.now(),
                                rr.channel || alvo.canal || canal, rr.ts);
          let extra = '';
          if(alvo.confirmar && rr && rr.ts){
            const c = await poeCheck(env, rr.channel || alvo.canal || canal, rr.ts);
            extra = c === 'ok' ? ' Com o ✅.' : ' Sem o ✅: ' + c + '.';
          } else if(alvo.confirmar){
            extra = ' Sem o ✅: o Slack não devolveu o id da mensagem.';
          }
          msg = '"' + (alvo.titulo || 'aviso') + '" postado no canal.' + extra;
        }
      }catch(e){ msg = 'Não consegui postar: ' + (e && e.message || 'erro'); }
      await fetch(p.get('response_url'), { method:'POST', headers:{'content-type':'application/json'},
        body: JSON.stringify({ response_type:'ephemeral', text: msg }) });
    })());
    return Response.json({ response_type:'ephemeral', text:'Postando...' });
  }

  const responseUrl = p.get('response_url');
  /* Em canal só de aviso o comando ainda funciona — quem digitou quer uma
     resposta —, mas ela sai privada. Calar aqui também faria a pessoa achar
     que o MR KASH quebrou, e isso é pior que uma resposta que ninguém mais
     vê. O canal continua limpo: ninguém além de quem perguntou lê. */
  const calado = (cfg.soAviso || []).includes(p.get('channel_id'));
  ctx.waitUntil((async () => {
    let txt, deuCerto = true;
    try{
      const d = await carregar(env);
      /* APRENDER vai junto aqui também: corrigir ele por comando tem que
         valer tanto quanto corrigir por menção. */
      txt = await colher(env, cfg,
        await perguntar(env, texto, briefing(d, escopoSlack(cfg)), null, APRENDER,
                        { consultar: (args) => consultar(d, escopoSlack(cfg), args) }),
        user);
    }catch(e){ txt = 'Deu ruim aqui: ' + (e && e.message || 'erro'); deuCerto = false; }
    /* Resposta vai pro canal: a regra de não atender no privado vale aqui
       também. Efêmera fica num canal mas só quem perguntou lê e não sobra
       histórico — é a DM com outra roupa. O Slack mostra junto o comando
       que a pessoa digitou, então fica o par pergunta-resposta.
       Erro continua privado: não é resposta, é defeito, e encher o canal
       com pilha de erro não registra nada que sirva. */
    const corpo = (deuCerto && !calado)
      ? { response_type: 'in_channel', replace_original: false, text: txt }
      /* Resposta que ficou privada ganha o botão: em canal só de aviso ela
         nasce assim de propósito, e às vezes o dono dela quer publicar
         mesmo assim. Erro não ganha botão — defeito não se publica. */
      : (deuCerto
          ? { response_type: 'ephemeral', text: txt,
              blocks: blocosComPublicar(txt, await guardarParaPublicar(env, txt)) }
          : { response_type: 'ephemeral', text: txt });
    await fetch(responseUrl, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(corpo) });
  })());
  // ack imediato: o Slack mostra isso enquanto ele pensa
  return Response.json({ response_type: 'ephemeral', text: 'Lendo teus números...' });
}

/* O botão "Testar" da tela de avisos. Posta agora, sem esperar o horário.

   Exige o token da sessão do Supabase e confere com o Supabase antes de
   postar: sem isso este endereço seria uma porta aberta pra qualquer um
   despejar mensagem no canal da empresa — basta conhecer a URL. O token do
   Slack fica no servidor, então o navegador não tem como postar sozinho;
   por isso o caminho passa por aqui. */
/* ══ AVISAR NA HORA ════════════════════════════════════════════════════
   Mesma varredura do cron, com o filtro de um lançamento. Não duplica
   regra nenhuma: cartão, recado na thread e selo do ciclo continuam saindo
   de `acompanharReceitas`.

   Autenticação igual à do `aviso-agora`: sessão do Supabase no cabeçalho.
   Sem ela, qualquer um com a URL faria o Worker escrever no canal.

   Falhar aqui não pode quebrar nada do lado de lá — quem chama é um
   `fetch` solto depois do carimbo, e o cron passa de novo em dez minutos
   de qualquer jeito. Por isso o erro vira resposta, não exceção. */
async function avisarLancamentoAgora(request, env){
  const erro = (e, st) => Response.json({ ok:false, erro:e }, { status: st || 400 });
  const jwt = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if(!jwt) return erro('sem sessão', 401);
  const quem = await fetch(env.SUPABASE_URL + '/auth/v1/user', {
    headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: 'Bearer ' + jwt } });
  if(!quem.ok) return erro('sessão inválida', 401);

  let localId = 0;
  try{ const b = (await request.json()) || {}; localId = Number(b.localId) || 0; }catch(_){}
  if(!localId) return erro('sem localId');

  try{
    const cfg = await cfgSlack(env);
    const canal = cfg.canalRec || cfg.canal;
    if(!canal) return erro('canal não configurado');
    const r = await acompanharReceitas(env, canal, cfg.cartaoCampos, localId);
    return Response.json({ ok:true, lancamento: localId, resultado: r });
  }catch(e){
    console.error('[trilha] aviso imediato do ' + localId + ':', e && e.message);
    return erro('não consegui avisar agora: ' + (e && e.message || 'erro'), 500);
  }
}

async function avisoAgora(request, env){
  const erro = (e, st) => Response.json({ ok:false, erro:e }, { status: st || 400 });
  const jwt = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if(!jwt) return erro('sem sessão', 401);
  const quem = await fetch(env.SUPABASE_URL + '/auth/v1/user', {
    headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: 'Bearer ' + jwt } });
  if(!quem.ok) return erro('sessão inválida', 401);

  let texto = '', pedido = '', id = 0;
  try{ const b = (await request.json()) || {};
       texto = String(b.texto || '').trim(); pedido = String(b.canal || '').trim();
       id = Number(b.id) || 0; }catch(_){}
  const canal = pedido || (await cfgSlack(env)).canal;
  if(!canal) return erro('canal não configurado');
  if(!texto) return erro('sem texto');
  let check = '';
  try{
    const r = await postar(env, canal, texto);
    /* O "Testar" tinha que fazer exatamente o que o disparo faz, e não
       fazia: o ✅ só era marcado no caminho do cron. Testar uma coisa e
       mandar outra é pior que não ter teste — ele conferiu e concluiu que
       a reação estava quebrada, quando só faltava aqui. */
    if(!r || !r.ts){
      check = 'o Slack não devolveu o id da mensagem';
    } else {
      const lista = await listaDeAvisos(env);
      /* Acha pelo id quando ele vem. Sem id — página em cache, que é o caso
         mais comum logo depois de um deploy — cai pro texto: a mensagem que
         acabou de sair É o texto do aviso, resolvido. Depender do cliente
         mandar tudo certo fez este teste falhar calado três vezes. */
      let aviso = id ? lista.find(a => Number(a.id) === id) : null;
      if(!aviso){
        const limpo = x => String(x || '').replace(/\s+/g, ' ').trim();
        aviso = lista.find(a => limpo(avisoResolve(a.texto, agoraSP2(), a)) === limpo(texto))
             || lista.find(a => limpo(a.texto) === limpo(texto));
      }
      const onde = r.channel || canal;
      if(!aviso) check = 'não achei esse aviso na nuvem' + (id ? ' (id ' + id + ')' : ' pelo texto');
      else if(!aviso.confirmar) check = 'o aviso "' + (aviso.titulo||'?') + '" não está pedindo confirmação';
      else check = await poeCheck(env, onde, r.ts);
      /* Registra TODO teste, com ou sem ✅: é esta marca que o "limpar
         testes" usa pra saber o que pode apagar. Guardar só os que reagiram
         deixaria o resto encalhado no canal pra sempre. */
      await gravarDisparo(env, (aviso && aviso.id) || 0, 'teste-' + Date.now(), onde, r.ts);
      console.log('[aviso] teste id=' + (id || '-') + ' achou=' + (aviso ? aviso.id : 'nao') +
                  ' confirmar=' + (aviso ? !!aviso.confirmar : '-') +
                  ' canal=' + onde + ' ts=' + r.ts + ' check=' + check);
    }
  }catch(e){ return erro((e && e.message) || 'falhou', 502); }
  return Response.json({ ok:true, check });
}

/* Só sessão do Forekash passa: estes dois endereços expõem o quadro de
   pessoas e de canais do workspace, que não é coisa pra ficar aberta. */
async function sessaoValida(request, env){
  return !!(await sessaoDaOrg(request, env));
}

/* QUEM É, E SE É DAQUI.

   `sessaoValida` só perguntava "este token é de um usuário do projeto?" — e
   respondia sim pra QUALQUER conta do Supabase, de qualquer empresa. Com uma
   organização só isso era inofensivo; com o Forekash indo pro mercado, o
   token de um cliente passaria no portão e mexeria no Slack de outro.

   Devolve `{ id, email, papel }` ou null. O papel vem de `org_members`, que
   é a mesma fonte que as políticas do banco usam — portão e RLS concordando
   em vez de cada um ter a sua verdade. */
async function sessaoDaOrg(request, env){
  const jwt = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if(!jwt) return null;
  const r = await fetch(env.SUPABASE_URL + '/auth/v1/user', {
    headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: 'Bearer ' + jwt } });
  if(!r.ok) return null;
  let u = null;
  try{ u = await r.json(); }catch(_){ return null; }
  if(!u || !u.id) return null;
  try{
    const m = await fetch(env.SUPABASE_URL +
      `/rest/v1/org_members?org_id=eq.${env.FOREKASH_ORG_ID}&user_id=eq.${u.id}&select=role&limit=1`,
      { headers: { apikey: env.SUPABASE_SERVICE_KEY,
                   Authorization: 'Bearer ' + env.SUPABASE_SERVICE_KEY } });
    if(!m.ok) return null;
    const linhas = await m.json();
    if(!Array.isArray(linhas) || !linhas.length) return null;   // não é desta casa
    return { id: u.id, email: u.email || '', papel: linhas[0].role || '' };
  }catch(_){ return null; }
}

/* Só quem manda na casa mexe em acesso. Contador e papéis de leitura não
   convidam ninguém — senão o convidado convida de volta e o controle vaza. */
async function sessaoDeDono(request, env){
  const s = await sessaoDaOrg(request, env);
  return (s && (s.papel === 'owner' || s.papel === 'admin')) ? s : null;
}

async function pessoasSlack(request, env){
  const erro = (e, st) => Response.json({ ok:false, erro:e }, { status: st || 400 });
  if(!await sessaoValida(request, env)) return erro('sem sessão', 401);
  if(!env.SLACK_BOT_TOKEN) return erro('sem token do Slack');
  try{
    const r = await fetch('https://slack.com/api/users.list?limit=400', {
      headers: { Authorization: 'Bearer ' + env.SLACK_BOT_TOKEN } });
    const j = await r.json();
    if(!j.ok) return Response.json({ ok:false, erro: j.error || 'slack recusou',
      escopo: j.error === 'missing_scope' ? 'users:read' : null }, { status: 502 });
    const gente = (j.members || [])
      .filter(m => m && !m.deleted && !m.is_bot && m.id !== 'USLACKBOT')
      .map(m => ({ id: m.id,
                   nome: (m.profile && (m.profile.real_name || m.profile.display_name)) || m.name }))
      .sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'));
    return Response.json({ ok:true, pessoas: gente });
  }catch(e){ return erro((e && e.message) || 'falhou', 502); }
}

/* Apaga do canal as mensagens que os TESTES postaram. Só essas: a trava é
   a marca 'teste-' na chave do disparo, posta na hora da gravação. Aviso de
   verdade não tem essa marca e não é tocado por este caminho — apagar um
   lembrete que o time já leu seria pior que deixar teste encalhado.

   O Slack só deixa um bot apagar o que ele mesmo postou, o que é uma
   segunda trava de graça. */
async function limparTestes(request, env){
  const erro = (e, st) => Response.json({ ok:false, erro:e }, { status: st || 400 });
  if(!await sessaoValida(request, env)) return erro('sem sessão', 401);
  const d = await lerDisparos(env);
  const alvos = Object.keys(d).filter(k => k.includes('|teste-'));
  if(!alvos.length) return Response.json({ ok:true, apagadas:0, falhas:[] });

  let apagadas = 0; const falhas = [];
  for(const k of alvos){
    const x = d[k] || {};
    if(!x.canal || !x.ts){ delete d[k]; continue; }
    try{
      const r = await fetch('https://slack.com/api/chat.delete', {
        method:'POST',
        headers:{ Authorization:'Bearer ' + env.SLACK_BOT_TOKEN, 'content-type':'application/json' },
        body: JSON.stringify({ channel: x.canal, ts: x.ts })
      });
      const j = await r.json();
      /* Já apagada na mão conta como sucesso: o objetivo é não estar lá. */
      if(j.ok || j.error === 'message_not_found'){ apagadas++; delete d[k]; }
      else falhas.push(j.error || 'recusou');
    }catch(e){ falhas.push((e && e.message) || 'falhou'); }
  }
  await fetch(env.SUPABASE_URL + '/rest/v1/module_blobs?on_conflict=org_id,module', {
    method: 'POST',
    headers: { apikey: env.SUPABASE_SERVICE_KEY,
               Authorization: 'Bearer ' + env.SUPABASE_SERVICE_KEY,
               'content-type': 'application/json', Prefer: 'resolution=merge-duplicates' },
    body: JSON.stringify({ org_id: env.FOREKASH_ORG_ID, module: 'avisos_disparos', data: d })
  });
  return Response.json({ ok:true, apagadas, falhas: [...new Set(falhas)] });
}

/* ══ ACESSO COMPARTILHADO ═══════════════════════════════════════════
   Quem entra no Forekash desta empresa, e com que papel. A lista vive em
   `org_members`, a MESMA tabela que as políticas do banco consultam — então
   tirar alguém daqui tira o acesso de verdade, não só da tela.

   O e-mail precisa já ter conta no Forekash: `org_members.user_id` é NOT
   NULL e aponta pra `auth.users`. Convidar alguém que nunca entrou criaria
   uma linha órfã, então o fluxo é: a pessoa cria a conta, você libera aqui. */
const FK_PAPEIS = {
  admin:    'Administrador · vê e mexe em tudo',
  contador: 'Contador · só o módulo Contador, somente leitura',
  leitura:  'Somente leitura · vê tudo, não altera nada'
};

async function acessoListar(request, env){
  const s = await sessaoDeDono(request, env);
  if(!s) return Response.json({ ok:false, erro:'sem permissão' }, { status: 403 });
  const base = { apikey: env.SUPABASE_SERVICE_KEY, Authorization: 'Bearer ' + env.SUPABASE_SERVICE_KEY };
  const r = await fetch(env.SUPABASE_URL +
    `/rest/v1/org_members?org_id=eq.${env.FOREKASH_ORG_ID}&select=user_id,role,invited_at,accepted_at`,
    { headers: base });
  if(!r.ok) return Response.json({ ok:false, erro:'não li a lista' }, { status: 502 });
  const membros = await r.json();
  /* O e-mail mora em auth.users, que o PostgREST não expõe. A API de admin
     expõe, e é a única com direito — por isso isto só existe no servidor. */
  const emails = {};
  try{
    const u = await fetch(env.SUPABASE_URL + '/auth/v1/admin/users?per_page=200', { headers: base });
    if(u.ok){
      const j = await u.json();
      for(const x of (j.users || j || [])) if(x && x.id) emails[x.id] = x.email || '';
    }
  }catch(_){}
  return Response.json({ ok:true, papeis: FK_PAPEIS, eu: s.id,
    membros: (membros || []).map(m => ({
      userId: m.user_id, email: emails[m.user_id] || '(e-mail não encontrado)',
      papel: m.role, desde: m.invited_at, aceitou: !!m.accepted_at })) });
}

async function acessoConvidar(request, env){
  const s = await sessaoDeDono(request, env);
  if(!s) return Response.json({ ok:false, erro:'sem permissão' }, { status: 403 });
  let email = '', papel = '';
  try{ const b = await request.json() || {};
       email = String(b.email || '').trim().toLowerCase();
       papel = String(b.papel || '').trim(); }catch(_){}
  if(!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))
    return Response.json({ ok:false, erro:'e-mail inválido' }, { status: 400 });
  if(!FK_PAPEIS[papel])
    return Response.json({ ok:false, erro:'papel desconhecido' }, { status: 400 });

  const base = { apikey: env.SUPABASE_SERVICE_KEY, Authorization: 'Bearer ' + env.SUPABASE_SERVICE_KEY,
                 'content-type': 'application/json' };
  let achado = null;
  try{
    const u = await fetch(env.SUPABASE_URL + '/auth/v1/admin/users?per_page=200', { headers: base });
    if(u.ok){
      const j = await u.json();
      achado = (j.users || j || []).find(x => x && String(x.email || '').toLowerCase() === email) || null;
    }
  }catch(_){}
  if(!achado)
    return Response.json({ ok:false, semConta:true,
      erro:'esse e-mail ainda não tem conta no Forekash — peça pra pessoa criar e tente de novo' },
      { status: 404 });
  if(achado.id === s.id)
    return Response.json({ ok:false, erro:'esse é você' }, { status: 400 });

  const ins = await fetch(env.SUPABASE_URL + '/rest/v1/org_members?on_conflict=org_id,user_id', {
    method: 'POST',
    headers: Object.assign({ Prefer: 'resolution=merge-duplicates,return=representation' }, base),
    body: JSON.stringify({ org_id: env.FOREKASH_ORG_ID, user_id: achado.id,
                           role: papel, invited_by: s.id })
  });
  if(!ins.ok)
    return Response.json({ ok:false, erro:'não gravei: ' + (await ins.text()).slice(0,160) }, { status: 502 });
  return Response.json({ ok:true, email, papel });
}

async function acessoRevogar(request, env){
  const s = await sessaoDeDono(request, env);
  if(!s) return Response.json({ ok:false, erro:'sem permissão' }, { status: 403 });
  let userId = '';
  try{ userId = String(((await request.json()) || {}).userId || '').trim(); }catch(_){}
  if(!userId) return Response.json({ ok:false, erro:'sem usuário' }, { status: 400 });
  /* Tirar o próprio acesso deixaria a organização sem dono e sem volta pela
     tela — o conserto seria no painel do Supabase. */
  if(userId === s.id)
    return Response.json({ ok:false, erro:'você não pode remover o próprio acesso' }, { status: 400 });
  const r = await fetch(env.SUPABASE_URL +
    `/rest/v1/org_members?org_id=eq.${env.FOREKASH_ORG_ID}&user_id=eq.${userId}`, {
    method: 'DELETE',
    headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: 'Bearer ' + env.SUPABASE_SERVICE_KEY }
  });
  if(!r.ok) return Response.json({ ok:false, erro:'não removi' }, { status: 502 });
  return Response.json({ ok:true });
}

async function canaisSlack(request, env){
  const erro = (e, st) => Response.json({ ok:false, erro:e }, { status: st || 400 });
  if(!await sessaoValida(request, env)) return erro('sem sessão', 401);

  /* Varrer o workspace são até 12 idas ao Slack, uma atrás da outra — num
     workspace de centenas de canais isso leva segundos, e acontecia a cada
     vez que a tela abria. Guarda por 10 minutos. Convidou o MR KASH num
     canal novo? O botão "atualizar" fura o cache; não precisa recarregar
     a página nem esperar o prazo. */
  const cacheKey = 'canais:' + env.FOREKASH_ORG_ID;
  const forcar = new URL(request.url).searchParams.get('atualizar');
  if(!forcar && env.SLACK_INSTALLS){
    try{
      const guardado = await env.SLACK_INSTALLS.get(cacheKey);
      if(guardado) return new Response(guardado,
        { headers:{ 'content-type':'application/json', 'x-cache':'kv' } });
    }catch(_){}
  }
  if(!env.SLACK_BOT_TOKEN) return erro('sem token do Slack');

  const achados = [];
  let cursor = '';
  try{
    /* 12 páginas = 2400 canais. O limite anterior, de 4, cortava em 800 —
       e num workspace deste tamanho o que ficava de fora sumia em silêncio,
       sem a tela ter como saber que a lista estava incompleta. */
    for(let i = 0; i < 12; i++){
      const q = new URLSearchParams({ limit: '200', exclude_archived: 'true',
        types: 'public_channel,private_channel' });
      if(cursor) q.set('cursor', cursor);
      /* `conversations.list` e não `users.conversations`: aquele só devolvia
         os canais onde o MR KASH já tinha entrado, então o #taller nunca
         aparecia pra escolher. Aqui vem o workspace todo, e cada um diz se
         ele é membro — quem não é, ele entra na hora de postar. */
      const r = await fetch('https://slack.com/api/conversations.list?' + q, {
        headers: { Authorization: 'Bearer ' + env.SLACK_BOT_TOKEN } });
      const j = await r.json();
      if(!j.ok){
        /* missing_scope é o caso comum e tem conserto conhecido — devolve o
           nome do escopo em vez de "deu erro". */
        return Response.json({ ok:false, erro: j.error || 'slack recusou',
          escopo: j.error === 'missing_scope' ? 'channels:read,groups:read' : null }, { status: 502 });
      }
      for(const c of (j.channels || []))
        achados.push({ id: c.id, nome: c.name, privado: !!c.is_private,
                       membro: c.is_member !== false });
      cursor = (j.response_metadata && j.response_metadata.next_cursor) || '';
      if(!cursor) break;
    }
  }catch(e){ return erro((e && e.message) || 'falhou', 502); }

  /* Onde ele já está vem primeiro. Num workspace de centenas de canais, o
     punhado em que o MR KASH foi convidado é o que alguém procura em 99%
     das vezes — e era justamente o que ficava perdido no meio do alfabeto. */
  achados.sort((a, b) => (b.membro - a.membro) || a.nome.localeCompare(b.nome, 'pt-BR'));
  const corpo = JSON.stringify({ ok:true, padrao: (await cfgSlack(env)).canal,
                                 truncou: !!cursor, canais: achados });
  if(env.SLACK_INSTALLS){
    try{ await env.SLACK_INSTALLS.put(cacheKey, corpo, { expirationTtl: 600 }); }catch(_){}
  }
  return new Response(corpo, { headers:{ 'content-type':'application/json', 'x-cache':'slack' } });
}

/* avisoResolve espera um Date; agoraSP() devolve as partes em São Paulo.
   Este converte pra Date sem sair do fuso. */
function agoraSP2(){
  const t = agoraSP();
  return new Date(t.ano, t.mes - 1, t.dia, t.hora, t.minuto);
}

/* O gráfico em bloco de código: é o que chega igual no celular e no desktop.
   O rodapé fica FORA do bloco porque é fala, não dado. */
function montarGrafico(d, id, op){
  const g = grafico(d, id, op);
  if(!g) return 'Não tenho dado pra desenhar isso.';
  return '*' + g.titulo + '*\n```\n' + g.corpo + '\n```' + (g.rodape ? '\n' + g.rodape : '');
}

/* ── O clique nos botões ─────────────────────────────────────────────────
   É aqui, e só aqui, que algo é gravado. A proposta chega dentro do próprio
   botão, assinada pelo Slack; a permissão é conferida de novo, porque quem
   clica não é necessariamente quem pediu — num canal, qualquer um vê o
   cartão. */
/* ══ "MOSTRAR NO CANAL" ═══════════════════════════════════════════════════

   Resposta efêmera é a DM com outra roupa: só quem perguntou lê, e não sobra
   histórico. Isso é certo por padrão — o canal é do time, e nem todo número
   que ele pergunta é assunto de todos. Mas a decisão de compartilhar é dele,
   e até agora não existia o gesto: ou nascia pública, ou morria privada.

   O texto viaja no próprio botão quando é curto. Passando disso, vai pro KV
   com chave sorteada e uma hora de validade — o `value` do Slack tem teto de
   2000 caracteres, e resposta com gráfico estoura fácil. */
function blocosComPublicar(txt, chave){
  return [
    { type:'section', text:{ type:'mrkdwn', text: String(txt).slice(0, 2900) } },
    { type:'actions', block_id:'publicar', elements:[{
        type:'button', action_id:'publicar', value: chave,
        text:{ type:'plain_text', text:'Mostrar no canal' } }] },
    { type:'context', elements:[{ type:'mrkdwn',
        text:'Só você está vendo isto. O botão posta no canal, assinado pelo MR KASH.' }] }
  ];
}
async function guardarParaPublicar(env, txt){
  const t = String(txt || '');
  if(t.length <= 1800) return 't:' + t;
  const chave = 'pub:' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  try{
    if(env.SLACK_INSTALLS){ await env.SLACK_INSTALLS.put(chave, t, { expirationTtl: 3600 }); return 'k:' + chave; }
  }catch(e){ console.warn('[publicar] KV:', e && e.message); }
  /* Sem KV, publica o que couber em vez de perder o botão. */
  return 't:' + t.slice(0, 1800);
}

async function interativoSlack(request, env, ctx){
  const corpo = await request.text();
  const assinado = await assinaturaValida(env, request.headers.get('x-slack-signature'),
                                          request.headers.get('x-slack-request-timestamp'), corpo);
  if(!assinado) return new Response('assinatura inválida', { status: 401 });
  const p = JSON.parse(new URLSearchParams(corpo).get('payload') || '{}');
  if(p.type !== 'block_actions') return ok();
  env = await envDoTime(env, (p.team && p.team.id) || p.team_id);

  const acao = (p.actions || [])[0] || {};
  const quem = (p.user || {}).id;
  const url = p.response_url;
  const responder = (txt) => fetch(url, { method:'POST', headers:{'content-type':'application/json'},
    body: JSON.stringify({ replace_original: true, text: txt }) });

  /* Publicar é do dono da mensagem: o botão só existe na efêmera dele, então
     quem clicou é quem perguntou. Some a efêmera e nasce a pública. */
  if(acao.action_id === 'publicar'){
    ctx.waitUntil((async () => {
      const v = String(acao.value || '');
      let txt = '';
      if(v.startsWith('k:')){
        try{ txt = (env.SLACK_INSTALLS ? await env.SLACK_INSTALLS.get(v.slice(2)) : '') || ''; }
        catch(e){ console.warn('[publicar] KV:', e && e.message); }
        if(!txt) txt = 'A resposta expirou — pergunte de novo e publique na hora.';
      } else txt = v.slice(2);
      await fetch(url, { method:'POST', headers:{'content-type':'application/json'},
        body: JSON.stringify({ delete_original: true }) });
      await fetch(url, { method:'POST', headers:{'content-type':'application/json'},
        body: JSON.stringify({ response_type:'in_channel', replace_original:false, text: txt }) });
    })());
    return ok();
  }

  // gráfico não grava nada, então não passa pela lista
  if(String(acao.action_id || '').startsWith('graf:')){
    const id = acao.action_id.slice(5);
    ctx.waitUntil((async () => {
      let txt;
      try{ txt = montarGrafico(await carregar(env), id, escopoSlack(await cfgSlack(env))); }
      catch(e){ txt = 'Não desenhei: ' + (e && e.message || 'erro'); }
      /* O menu era efêmero. Substituir ele deixava o gráfico privado — some
         com o menu e manda o gráfico como mensagem do canal. */
      await fetch(url, { method:'POST', headers:{'content-type':'application/json'},
        body: JSON.stringify({ delete_original: true }) });
      await fetch(url, { method:'POST', headers:{'content-type':'application/json'},
        body: JSON.stringify({ response_type:'in_channel', replace_original:false, text: txt }) });
    })());
    return ok();
  }

  if(!podeEscrever(await cfgSlack(env), quem)){
    /* Diz o ID de quem clicou: o erro mais comum é um ID colado pela metade
       na variável, e dizer a alguém o próprio ID não entrega nada. */
    ctx.waitUntil(responder('Lançar no financeiro não é pra ti.\n_(teu id é `' + quem + '`)_'));
    return ok();
  }
  if(acao.action_id === 'cancelar'){
    ctx.waitUntil(responder('Cancelado. Nada foi gravado.'));
    return ok();
  }
  if(acao.action_id !== 'confirmar') return ok();

  ctx.waitUntil((async () => {
    try{
      const c = JSON.parse(acao.value || '{}');
      const l = await criarLancamento(env, {
        tipo: c.t === 'g' ? 'ganho' : 'gasto', valor: c.v, data: c.dt,
        descricao: c.ds, categoria: c.c, contraparte: c.cp, conta: c.ct
      }, quem);
      const v = (Math.abs(Number(c.v)||0)).toLocaleString('pt-BR',{minimumFractionDigits:2,maximumFractionDigits:2});
      await responder('*Lançado.* ' + (c.cp || c.ds || 'sem fornecedor') + ', R$ ' + v +
        '. Está no Extrato Financeiro como pendente, nº ' + (l.local_id || '?') + '.');
    }catch(e){
      await responder('Não gravei: ' + (e && e.message || 'erro') + '\n_Nada foi alterado._');
    }
  })());
  return ok();
}

/* O QUE JÁ FOI DITO NESTA THREAD.

   `perguntar` recebia `null` aqui: cada menção era a primeira da vida dele.
   Ele não enxergava que acabara de dar aquela resposta, não enxergava a
   correção que veio logo depois, e repetia o mesmo número três vezes
   discutindo com quem estava olhando a tela. A persona manda "ele tem razão,
   reconhece em três palavras e segue" — regra impossível de cumprir sem ver
   a conversa. Era a maior parte do "parece uma IA qualquer".

   Degrada em silêncio: instalação antiga pode não ter o escopo de histórico.
   Sem memória ele responde pior; estourando aqui ele não responde nada. */
async function historicoThread(env, m){
  const ts = m && (m.thread_ts || m.ts);
  if(!ts || !m.channel) return null;
  try{
    const q = new URLSearchParams({ channel: m.channel, ts: ts, limit: '20' });
    const r = await fetch('https://slack.com/api/conversations.replies?' + q, {
      headers: { Authorization: 'Bearer ' + env.SLACK_BOT_TOKEN } });
    const j = await r.json();
    if(!j.ok || !Array.isArray(j.messages)) return null;
    const out = [];
    for(const x of j.messages){
      if(!x || !x.text || x.ts === m.ts) continue;   // a pergunta de agora entra depois
      const txt = String(x.text).replace(/<@[^>]+>/g, '').trim();
      if(txt) out.push({ role: x.bot_id ? 'assistant' : 'user', content: txt });
    }
    return out.length ? out : null;
  }catch(_){ return null; }
}

async function responder(env, m){
  const texto = String(m.text || '').replace(/<@[^>]+>/g, '').trim();
  if(!texto) return;
  const cfgC = await cfgSlack(env);
  /* Canal só de aviso: ele não responde, e não responde em silêncio mesmo.
     Uma linha do tipo "aqui eu não converso" ainda é o bot falando no canal,
     e sairia toda vez que alguém o citasse de passagem. */
  if((cfgC.soAviso || []).includes(m.channel)) return;
  const d = await carregar(env);
  /* APRENDER vem ANTES de LANCAR e GRAFICAR: os dois terminam dizendo
     "para qualquer outra mensagem, responda normalmente e não escreva o
     bloco", e com a regra de aprender logo atrás disso ela ficava lida
     como mais uma exceção que não vale. */
  const cfg = cfgC;
  const hist = await historicoThread(env, m);
  const bruto = await perguntar(env, texto, briefing(d, escopoSlack(cfg)), hist,
                                APRENDER + LANCAR + GRAFICAR + '\n\n' + vocabulario(d),
                                { consultar: (args) => consultar(d, escopoSlack(cfg), args) });
  const resp = await colher(env, cfg, bruto, m.user);
  const thread = { thread_ts: m.thread_ts || m.ts };

  /* Gráfico pedido por menção sai no canal, não efêmero — é mensagem de
     verdade, não resposta de comando. */
  const g = /^[ \t]*GRAFICO[ \t]*:[ \t]*([a-z]+)/mi.exec(resp);
  if(g){
    /* `reply_broadcast` manda o gráfico pra thread E pro canal. Resposta de
       pergunta pode ficar na thread; gráfico é feito pra todo mundo ver, e
       thread colapsada esconde de quem não abrir. */
    await postar(env, m.channel, montarGrafico(d, g[1].toLowerCase(), escopoSlack(cfg)),
                 Object.assign({ reply_broadcast: true }, thread));
    return;
  }

  const { prosa, dados } = separarLancamento(resp);
  if(dados && dados.valor){
    /* Proposta, não gravação. O cartão é o modal que o Slack não tem. */
    await postar(env, m.channel, prosa || 'Confere antes de eu gravar:',
                 Object.assign({ blocks: cartaoLancamento(dados) }, thread));
  } else {
    await postar(env, m.channel, prosa || resp, thread);
  }
}

// ── Avisos do mês ───────────────────────────────────────────────────────
/* O cron dispara todo dia; quem decide se é dia de falar é esta função.
   Fazer assim em vez de um cron por aviso mantém a regra de "quando" no
   código, onde dá pra ler, em vez de espalhada na configuração. */
/* Gêmeo do avisoResolve() do app. Se os dois resolverem diferente, a prévia
   mente — e a prévia é a única coisa que alguém olha antes de deixar um
   lembrete rodando sozinho por um ano. */
const AV_MES_CURTO = ['jan','fev','mar','abr','mai','jun','jul','ago','set','out','nov','dez'];
const AV_MES_LONGO = ['janeiro','fevereiro','março','abril','maio','junho',
                      'julho','agosto','setembro','outubro','novembro','dezembro'];
function avisoResolve(txt, quando, aviso){
  const d = (quando instanceof Date && !isNaN(quando)) ? quando : new Date();
  const diaPag = Number((aviso || {}).diaPagamento) || 0;
  const mes = (delta, longo) => {
    const x = new Date(d.getFullYear(), d.getMonth() + delta, 1);
    return longo ? AV_MES_LONGO[x.getMonth()]
                 : AV_MES_CURTO[x.getMonth()] + '/' + String(x.getFullYear()).slice(2);
  };
  const dois = n => String(n).padStart(2, '0');
  return String(txt || '').replace(/\{([^}\n]{1,40})\}/g, (todo, dentro) => {
    const k = dentro.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
    const longo = /\bextenso\b/.test(k);
    const base = k.replace(/\bextenso\b/, '').replace(/\s+/g, ' ').trim();
    if(base === 'mes') return mes(0, longo);
    if(base === 'mes passado' || base === 'mes anterior') return mes(-1, longo);
    if(base === 'mes que vem' || base === 'proximo mes') return mes(1, longo);
    if(base === 'ano') return String(d.getFullYear());
    if(base === 'data') return dois(d.getDate()) + '/' + dois(d.getMonth()+1) + '/' + d.getFullYear();
    /* Aviso que dispara dia 28 fala do pagamento do mês SEGUINTE. Sem o
       sufixo, saía a data do próprio mês — já vencida. */
    const q = _avQualifica(base);
    if(q.base === 'pagamento' || q.base === 'dia do pagamento')
      return diaPag ? _avDiaEm(d, diaPag, q.delta) : todo;
    const m = q.base.match(/^dia\s+(\d{1,2})$/);
    if(m) return _avDiaEm(d, Math.min(31, Math.max(1, Number(m[1]))), q.delta);
    return todo;
  });
}
function _avQualifica(base){
  let delta = 0, b = base;
  const tira = (rx, dd) => { if(rx.test(b)){ b = b.replace(rx, '').trim(); delta = dd; } };
  tira(/\s*(do\s+)?(mes\s+)?que\s+vem$/, 1);
  tira(/\s*(do\s+)?proximo\s+mes$/, 1);
  tira(/\s*(do\s+)?(mes\s+)?passado$/, -1);
  tira(/\s*(do\s+)?mes\s+anterior$/, -1);
  return { base: b.replace(/\s+/g, ' ').trim(), delta };
}
function _avDiaEm(d, n, delta){
  const x = new Date(d.getFullYear(), d.getMonth() + (delta || 0), 1);
  return String(n).padStart(2,'0') + '/' + String(x.getMonth() + 1).padStart(2,'0');
}


/* ── Quem já mandou ───────────────────────────────────────────────────
   Um lembrete mensal sem retorno é grito no escuro: ninguém sabe quem já
   fez, e quem fez segue sendo cobrado junto com quem não fez.

   A confirmação é um ✅ na própria mensagem, não um botão. É o gesto que
   todo mundo já faz no Slack sem pensar, aparece como contador do lado da
   mensagem e dá pra ver quem reagiu passando o mouse. Botão seria mais
   formal e menos usado.

   O MR KASH marca o ✅ sozinho logo depois de postar. Não é pra inflar o
   número — é porque reação vazia não aparece: sem alguém começar, não há
   pílula pra clicar, e aí cada pessoa teria que achar o emoji no seletor.
   A dele é descontada na hora de contar.                                */
const CONF_EMOJI = 'white_check_mark';

/* Onde cada disparo foi parar. Sem guardar canal e ts, não há como voltar
   depois pra perguntar ao Slack quem reagiu. */
async function lerDisparos(env){
  const r = await fetch(env.SUPABASE_URL +
    `/rest/v1/module_blobs?org_id=eq.${env.FOREKASH_ORG_ID}&module=eq.avisos_disparos&select=data`,
    { headers: { apikey: env.SUPABASE_SERVICE_KEY,
                 Authorization: 'Bearer ' + env.SUPABASE_SERVICE_KEY } });
  if(!r.ok) return {};
  const j = await r.json();
  return (j[0] && j[0].data) || {};
}

async function gravarDisparo(env, avisoId, slot, canal, ts){
  const d = await lerDisparos(env);
  /* Chave por aviso E por horário exato: o mesmo lembrete roda todo mês e
     cada envio tem a sua lista de quem confirmou. */
  d[String(avisoId) + '|' + slot] = { canal, ts, quando: new Date().toISOString() };
  /* Só os 24 disparos mais recentes. Isto cresce pra sempre e ninguém vai
     perguntar quem mandou a nota de dois anos atrás. */
  const chaves = Object.keys(d).sort((a, b) =>
    String((d[a]||{}).quando||'').localeCompare(String((d[b]||{}).quando||'')));
  while(chaves.length > 24) delete d[chaves.shift()];
  await fetch(env.SUPABASE_URL + '/rest/v1/module_blobs?on_conflict=org_id,module', {
    method: 'POST',
    headers: { apikey: env.SUPABASE_SERVICE_KEY,
               Authorization: 'Bearer ' + env.SUPABASE_SERVICE_KEY,
               'content-type': 'application/json', Prefer: 'resolution=merge-duplicates' },
    body: JSON.stringify({ org_id: env.FOREKASH_ORG_ID, module: 'avisos_disparos', data: d })
  });
}

async function poeCheck(env, canal, ts){
  try{
    const r = await fetch('https://slack.com/api/reactions.add', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + env.SLACK_BOT_TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify({ channel: canal, timestamp: ts, name: CONF_EMOJI })
    });
    const j = await r.json();
    /* Falhar aqui não derruba o aviso: a mensagem já foi, e sem a pílula as
       pessoas ainda conseguem reagir pelo seletor. Mas DEVOLVE o motivo —
       engolir isso me fez caçar o defeito três vezes às cegas. */
    if(j.ok || j.error === 'already_reacted') return 'ok';
    return j.error || 'recusou';
  }catch(e){ return (e && e.message) || 'falhou'; }
}

/* Quem reagiu em cada disparo guardado. O próprio bot sai da conta. */
async function quemConfirmou(env){
  const disparos = await lerDisparos(env);
  const eu = await idDoBot(env);
  const saida = {};
  for(const k of Object.keys(disparos)){
    const d = disparos[k];
    if(!d || !d.canal || !d.ts) continue;
    try{
      const r = await fetch('https://slack.com/api/reactions.get?channel=' +
        encodeURIComponent(d.canal) + '&timestamp=' + encodeURIComponent(d.ts), {
        headers: { Authorization: 'Bearer ' + env.SLACK_BOT_TOKEN } });
      const j = await r.json();
      if(!j.ok){ saida[k] = { erro: j.error || 'recusou' }; continue; }
      const rs = (j.message && j.message.reactions) || [];
      const check = rs.find(x => x.name === CONF_EMOJI) || { users: [] };
      saida[k] = { quando: d.quando,
                   quem: (check.users || []).filter(u => u !== eu) };
    }catch(e){ saida[k] = { erro: (e && e.message) || 'falhou' }; }
  }
  return saida;
}

/* Por token, não global: com dois workspaces conectados, um cache único
   faria o bot de uma empresa ser descontado da contagem da outra. */
const _idBot = new Map();
async function idDoBot(env){
  const k = env.SLACK_BOT_TOKEN || '';
  if(_idBot.has(k)) return _idBot.get(k);
  let id = '';
  try{
    const r = await fetch('https://slack.com/api/auth.test', {
      headers: { Authorization: 'Bearer ' + k } });
    const j = await r.json();
    id = j.ok ? j.user_id : '';
  }catch(_){}
  _idBot.set(k, id);
  return id;
}

/* O cron atende TODAS as empresas conectadas. Antes rodava com a variável
   de ambiente e pronto — com um segundo cliente instalado, os avisos dele
   simplesmente nunca sairiam, e sem erro nenhum pra denunciar.

   Uma empresa que falhe não pode calar as outras: cada uma no seu try. */
/* Uma empresa por instalação do Slack, com token e canal próprios. */
async function orgsInstaladas(env){
  const envs = [];
  if(env.SLACK_INSTALLS){
    try{
      const { keys } = await env.SLACK_INSTALLS.list({ prefix: 'org:' });
      for(const k of (keys || [])){
        try{
          const i = JSON.parse(await env.SLACK_INSTALLS.get(k.name));
          if(i && i.org && i.bot_token)
            envs.push(Object.assign({}, env,
              { FOREKASH_ORG_ID: i.org, SLACK_BOT_TOKEN: i.bot_token,
                ORG_ENV: env.ORG_ENV || env.FOREKASH_ORG_ID }));
        }catch(_){}
      }
    }catch(e){ console.warn('lista de instalações:', e && e.message); }
  }
  /* Sem nenhuma instalação por OAuth, vale a configuração por variável —
     é o que mantém a TALLER funcionando enquanto ela não reconecta. */
  if(!envs.length && env.SLACK_BOT_TOKEN) envs.push(env);
  return envs;
}

async function avisosDeTodos(env){
  for(const e of await orgsInstaladas(env)){
    try{ await avisosDoMes(e); }
    catch(err){ console.error('avisos de ' + e.FOREKASH_ORG_ID + ':', err && err.message); }
  }
}

/* Mesma volta dos avisos: cada empresa instalada tem o próprio token e o
   próprio canal. Reusa orgsInstaladas() pra não existirem duas listas de
   clientes que podem discordar uma da outra. */
async function trilhasDeTodos(env){
  for(const e of await orgsInstaladas(env)){
    try{
      const cfg = await cfgSlack(e);
      const canal = cfg.canalRec || cfg.canal;
      if(canal) await acompanharReceitas(e, canal, cfg.cartaoCampos);
      else console.warn('[trilha] ' + e.FOREKASH_ORG_ID + ' sem canal');
      /* Os avisos de lançamento são independentes da trilha de receita: a
         empresa pode querer só um dos dois. O canal padrão basta aqui. */
      if((cfg.avisosLanc || []).length){
        await avisarLancamentos(e, cfg, cfg.canal);
      }
    }catch(err){ console.error('trilha de ' + e.FOREKASH_ORG_ID + ':', err && err.message); }
  }
}

async function avisosDoMes(env){
  const canal = (await cfgSlack(env)).canal;
  if(!canal) throw new Error('nenhum canal configurado');
  const t = agoraSP();
  const lista = await listaDeAvisos(env);
  const disparos = await lerDisparos(env);
  for(const a of lista){
    if(!vaiDisparar(a, t)) continue;
    /* Trava contra repetição. O cron pode rodar de novo no mesmo minuto —
       a Cloudflare não promete exatamente uma execução — e postar duas
       vezes o mesmo lembrete no canal da empresa é o tipo de erro que
       ninguém esquece. A marca é o horário exato do aviso, não a hora da
       execução, então duas rodadas da mesma janela caem na mesma chave. */
    const slot = t.iso + 'T' + String(a.hora || '17:30').slice(0,5);
    if(disparos[String(a.id) + '|' + slot]) continue;
    /* Um aviso que falhe não pode derrubar os outros do mesmo horário. */
    const txt = avisoResolve(a.texto, t, a);
    try{
      const r = await postar(env, a.canal || canal, txt);
      const onde = (r && r.channel) || a.canal || canal;
      if(a.confirmar && r && r.ts){
        const c = await poeCheck(env, onde, r.ts);
        if(c !== 'ok') console.warn('[aviso] ' + (a.titulo||a.id) + ' sem ✅: ' + c);
      }
      /* Registra SEMPRE, com ou sem confirmação: é o que impede o segundo
         disparo da mesma janela. */
      await gravarDisparo(env, a.id, slot, onde, (r && r.ts) || '');
    }
    catch(e){ console.error('aviso "' + (a.titulo || '?') + '":', e && e.message); }
  }
}

/* O texto dos avisos saiu do código: mora no módulo `avisos`, editado na
   tela de Configurações do Forekash. Mudar um lembrete era deploy; agora é
   dois cliques. O que continua aqui é só QUANDO disparar, e essa conta é a
   mesma escrita no app — se as duas divergirem, a tela promete uma data e a
   mensagem chega noutra. */
async function listaDeAvisos(env){
  const r = await fetch(env.SUPABASE_URL +
    `/rest/v1/module_blobs?org_id=eq.${env.FOREKASH_ORG_ID}&module=eq.avisos&select=data`,
    { headers: { apikey: env.SUPABASE_SERVICE_KEY,
                 Authorization: 'Bearer ' + env.SUPABASE_SERVICE_KEY } });
  if(!r.ok) throw new Error('não li os avisos: ' + r.status);
  const j = await r.json();
  const d = (j[0] || {}).data || {};
  return Array.isArray(d.lista) ? d.lista : [];
}

/* Agora em São Paulo, decomposto. O cron roda em UTC e a conta feita lá
   erra o dia perto da meia-noite. */
export function agoraSP(){
  const f = new Intl.DateTimeFormat('en-CA', { timeZone:'America/Sao_Paulo',
    year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit',
    hour12:false, weekday:'short' });
  const p = {}; for(const x of f.formatToParts(new Date())) p[x.type] = x.value;
  const semana = { Sun:0, Mon:1, Tue:2, Wed:3, Thu:4, Fri:5, Sat:6 }[p.weekday] ?? 0;
  return { ano:+p.year, mes:+p.month, dia:+p.day, hora:+p.hour, minuto:+p.minute, semana,
           iso: p.year + '-' + p.month + '-' + p.day };
}

/* Dispara agora? O cron roda de hora em hora, então basta bater a hora —
   a janela do minuto fica solta de propósito: se o cron atrasar três
   minutos, o aviso do mês não pode simplesmente não acontecer. */
/* Janela do cron. Tem que casar com o intervalo em wrangler.jsonc: maior
   que o intervalo dispara duas vezes, menor deixa horário passar batido. */
const JANELA = 10;

export function vaiDisparar(a, t){
  if(!a || a.ativo === false || !String(a.texto || '').trim()) return false;
  /* Antes isto comparava só a hora. Um aviso marcado pras 14:30 saía às
     14:00 — o campo de minuto na tela era decoração, e ninguém ia
     desconfiar porque a mensagem CHEGAVA, só que meia hora antes. */
  const hhmm = String(a.hora || '17:30');
  const hora = Number(hhmm.slice(0,2)), minuto = Number(hhmm.slice(3,5)) || 0;
  const alvo = hora * 60 + minuto, agora = t.hora * 60 + t.minuto;
  if(agora < alvo || agora >= alvo + JANELA) return false;
  if(a.frequencia === 'unica')  return String(a.data || '') === t.iso;
  if(a.frequencia === 'semanal') return Number(a.diaSemana ?? 1) === t.semana;
  // mensal: dia 31 em mês de 30 cai no último dia, em vez de sumir
  const ultimo = new Date(t.ano, t.mes, 0).getDate();
  return Math.min(Number(a.dia || 1), ultimo) === t.dia;
}
