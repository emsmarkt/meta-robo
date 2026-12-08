/* ============================================================
   Robô CBO — Cloudflare Worker (cron 5 min)
   Mesmo motor de regras do dashboard. Começa em APPLY_MODE="dry"
   (só registra o que faria, NÃO aplica). Tudo baseado SÓ no dia de hoje (fuso BR).
   ============================================================ */

var API = 'https://graph.facebook.com/v21.0';
var RT_API = 'https://api.redtrack.io';
var DIAG = {}; // diagnostico da ultima coleta (aparece no /run)
var BLOCKED = [];     // contas BLOQUEADAS (status 2) que gastaram nos ult. 7 dias (p/ alerta Telegram)
var ACCT_STATUS = {}; // id da conta -> account_status atual (p/ resetar o "ja avisei" quando reativa)
var ACCT_ACTIVE_7D = {}; // id da conta (act_...) -> true se ATIVA (status 1) E gastou nos ult. 7 dias. O RESET so mexe nessas.
var DAILY_CAMPS = []; // CBO de orcamento DIARIO — o robo NAO aplica regra nelas; so alerta metricas caras no Telegram

/* Config das regras — padroes (iguais ao dashboard). Podem ser sobrescritos por VARIAVEIS
   do Cloudflare (R_*), pra ajustar sem mexer no codigo. Veja buildRules(env). */
var RULES = {
  dayGood: 1.6, dayOk: 1.2,
  minSpendJudge: 100, floorDaily: 85,
  cpaTarget: 175, cpaRopeGood: 190, minRoas: 1.3, cutDays: 364,
  /* PISO de ROAS p/ "ganhar" (so no ramo de ATE 5 vendas): <=2 vendas -> accBase(1.5);
     >2 vendas E dia BOM -> accGood(1.35); >2 vendas dia nao-bom -> accBase(1.5). */
  accBase: 1.5, accGood: 1.35, accGoodMinSales: 2,
  /* SEM venda: gastou >= isso -> CORTA (+cutDays 364d), a QUALQUER hora, 24h/dia. Unica regra de sem-venda. */
  cutNoSaleSpend: 100,
  /* AGENDA DE ORCAMENTO (dayparting): em horarios fixos BR reseta o orcamento de TODA campanha CBO ativa.
     CBO diario -> muda o daily_budget. CBO total -> muda o TERMINO p/ o diario desejado. Notifica no Telegram.
     Cron de 5 min pega o slot dentro da janela schedWindowMin. 1x por slot por dia (KV budSched). */
  budgetSchedule: [
    /* 23:30 — ESCALONADO por VENDAS DE ONTEM: (diario=CBO diario, total=CBO total). >3 vd: $300/$1000; 1-3 vd: $130/$300; 0 vd: $70/$150. */
    { h: 23, m: 30, tiers: [{ min: 4, daily: 300, total: 1000 }, { min: 1, daily: 130, total: 300 }, { min: 0, daily: 70, total: 150 }] },
    { h: 3, m: 0, tgt: 50, totalMax: true },   /* 03:00 — CBO total vai p/ +364d; CBO diario $50 (TST tbm entra, igual VALD) */
    { h: 10, m: 30, tgt: 500, skipIfSales: true } /* 10:30 — $500/dia. NAO reseta campanha que ja tem venda hoje. */
  ],
  schedWindowMin: 12, cutDaysMax: 364,
  /* RESTAURAR: ultima mudanca de termino foi CORTAR e a campanha recuperou (ROAS > isso) -> devolve o diario de antes. */
  restoreRoas: 1.5,
  /* ALERTA (so Telegram) p/ CBO de orcamento DIARIO: ATIVA, gasto>=$120, 0 venda, CPC>$2 e CPI>$55 (metricas caras). */
  dailyAlertSpend: 100, dailyAlertCpc: 2, dailyAlertCpi: 55,
  /* SEM venda: gasto >= limSpendTrigger($90) -> LIMITAR, trava ~$120 o DIA INTEIRO (sem horario).
     A Meta forca travar em ~1,33x o gasto, entao 90 x 1,33 ~= 120 (teto real). */
  limSpendTrigger: 90, limSpendCap: 120,
  limRoas: 1.5, // COM venda: ROAS < isso -> CORTAR (reduz orcamento). Subiu 1,4 -> 1,5 (24/07).
  limMinSpend: 1, // SO limita por ROAS se gasto > isso. Evita o falso ROAS 0 na virada (venda sincroniza antes do gasto).
  remLimRoas: 1.5, remLimStart: 10, remLimEnd: 23, // robo REMOVE o limite sozinho se ROAS > 1,5 entre remLimStart(10h) e remLimEnd(23h) BR (campanha recuperou).
  pauseRoas: 1.5, escRoas: 1.7, escPct: 0.20, pauseSalesBreak: 3, // ACOMPANHAR enquanto 1,3 < ROAS < 1,5 (01/10). escRoas (reativa/AUMENTA) segue 1,7
  critRoas: 1.4, critMinSpend: 50, critMinSales: 2, // 🔴 ROAS CRÍTICO (30/10): campanha ATIVA, gasto > critMinSpend($50), ROAS < 1,4 E >= critMinSales(2) vendas -> aviso Telegram + visual. SEM venda NÃO entra aqui (vai p/ noSaleSpend).
  noSaleSpend: 50, // 🛑 SEM VENDA: campanha ATIVA, 0 venda e gasto >= $50 (23/11, era $60/$80) -> em LIVE o robô PAUSA; avisa no Telegram (live e dry) a cada 30min por campanha com ID (25/11, era 10min).
  excRoas: 2.0, excMinSales: 3, scaleMult: 12, scaleUsePct: 0.2, releaseDaily: 500,
  aumRoasLow: 1.5, aumRoasHigh: 1.9, aumPctLow: 0.30, aumPctHigh: 0.70, aumMaxSales: 5,
  /* AUMENTAR (so SUGESTAO): so apos aumHourBR(20h) BR, ROAS de HOJE >= pauseRoas(1,5) E ROAS dos ult. 7 dias > aumRoas7dMin(1,4) -> subir o diario p/ aumMult(1,5)x o atual.
     <aumMaxSales(5) vendas: sempre. Campea (>=5): SO se nao houve aumento nos ult. aumCampeaDays(3) dias. */
  aumHourBR: 20, aumRoas7dMin: 1.4, aumMult: 1.5, aumCampeaDays: 3,
  /* minutos de CACHE (KV) do ROAS 7 dias — evita o 429 do RedTrack (2 chamadas/ciclo a cada 5 min). */
  roas7dTtlMin: 60,
  alert3dRoas: 1.0, alert3dMinSpend: 150,
  pauseCpc: 3, pauseSpend: 60, pauseAlertMin: 30, reactRoas: 1.6,  // AVISO REATIVAR: pausada ha >= pauseAlertMin(30) min E ROAS > reactRoas(1,6; era 1,4 — 22/11) -> Telegram (qualquer pausa, robo ou manual)
  alertRepeatMin: 30,  // repete o MESMO aviso Telegram da campanha SO a cada X min enquanto o estado durar (30 min = pedido 24/07)
  cooldownMin: 5       // minutos entre 2 aplicacoes na MESMA campanha (configuravel via R_COOLDOWN). = 1 ciclo do cron
};
/* Le os parametros das variaveis do Cloudflare (se existirem), senao usa o padrao acima. */
function buildRules(env) {
  var n = function(k, d) { var v = env && env[k]; var f = parseFloat(v); return (v !== undefined && v !== '' && !isNaN(f)) ? f : d; };
  return {
    dayGood: n('R_DAYGOOD', 1.6), dayOk: n('R_DAYOK', 1.2),
    minSpendJudge: n('R_MINSPEND', 100), floorDaily: n('R_FLOOR', 85), cutDays: n('R_CUTDAYS', 364),
    cpaTarget: n('R_CPATARGET', 175), cpaRopeGood: n('R_CPAROPE', 190),
    minRoas: n('R_MINROAS', 1.3),
    accBase: n('R_ACCBASE', 1.5), accGood: n('R_ACCGOOD', 1.35), accGoodMinSales: n('R_ACCGOODMINSALES', 2),
    cutNoSaleSpend: n('R_CUTNOSALE', 100),
    /* AGENDA de orcamento: R_BUDSCHED = "23:30=100,03:00=50,11:00=500" (hora BR = diario alvo). */
    /* Agenda hardcoded (23:30 escalonado por vendas de ontem nao cabe em string simples). Ver RULES.budgetSchedule acima. */
    budgetSchedule: [
      { h: 23, m: 30, tiers: [{ min: 4, daily: 300, total: 1000 }, { min: 1, daily: 130, total: 300 }, { min: 0, daily: 70, total: 150 }] },
      { h: 3, m: 0, tgt: 50, totalMax: true },
      { h: 10, m: 30, tgt: 500, skipIfSales: true }
    ],
    schedWindowMin: n('R_SCHEDWIN', 12), cutDaysMax: n('R_CUTDAYSMAX', 364),
    restoreRoas: n('R_RESTOREROAS', 1.5),
    dailyAlertSpend: n('R_DAILYSPEND', 100), dailyAlertCpc: n('R_DAILYCPC', 2), dailyAlertCpi: n('R_DAILYCPI', 55),
    pauseRoas: n('R_PAUSEROAS', 1.5), escRoas: n('R_ESCROAS', 1.7), escPct: n('R_ESCPCT', 0.20), pauseSalesBreak: n('R_PAUSESALESBREAK', 3),
    critRoas: n('R_CRITROAS', 1.4), critMinSpend: n('R_CRITMINSPEND', 50), critMinSales: n('R_CRITMINSALES', 2), noSaleSpend: n('R_NOSALESPEND', 50),
    limSpendTrigger: n('R_LIMTRIG', 90), limSpendCap: n('R_LIMCAP', 120),
    limRoas: n('R_LIMROAS', 1.5), limMinSpend: n('R_LIMMINSPEND', 1),
    remLimRoas: n('R_REMLIMROAS', 1.5), remLimStart: n('R_REMLIMSTART', 10), remLimEnd: n('R_REMLIMEND', 23),
    excRoas: n('R_EXCROAS', 2.0), excMinSales: n('R_EXCMINSALES', 3), scaleMult: n('R_SCALEMULT', 12),
    aumRoasLow: n('R_AUMROASLOW', 1.5), aumRoasHigh: n('R_AUMROASHIGH', 1.9), aumPctLow: n('R_AUMPCTLOW', 0.30), aumPctHigh: n('R_AUMPCTHIGH', 0.70), aumMaxSales: n('R_AUMMAXSALES', 5),
    aumHourBR: n('R_AUMHOURBR', 20), aumRoas7dMin: n('R_AUMROAS7D', 1.4), aumMult: n('R_AUMMULT', 1.5), aumCampeaDays: n('R_AUMCAMPEADIAS', 3),
    roas7dTtlMin: n('R_ROAS7DTTL', 60),
    scaleUsePct: n('R_SCALEUSEPCT', 0.2), releaseDaily: n('R_RELEASE', 500),
    alert3dRoas: n('R_ALERT3DROAS', 1.0), alert3dMinSpend: n('R_ALERT3DSPEND', 150),
    pauseCpc: n('R_PAUSECPC', 3), pauseSpend: n('R_PAUSESPEND', 60), pauseAlertMin: n('R_PAUSEALERTMIN', 30), reactRoas: n('R_REACTROAS', 1.6), alertRepeatMin: n('R_ALERTREPEAT', 30),
    cooldownMin: n('R_COOLDOWN', 5)
  };
}

/* ---------- helpers de data (fuso BR fixo, UTC-3) ---------- */
/* Hora ATUAL no fuso BR (UTC-3), 0-23. Usada p/ o teto sem-venda por horario. */
function brHour() { return new Date(Date.now() - 3 * 3600 * 1000).getUTCHours(); }
function brMinute() { return new Date(Date.now() - 3 * 3600 * 1000).getUTCMinutes(); }
function brDatePlus(days) {
  var d = new Date(Date.now() - 3 * 3600 * 1000);
  d.setUTCDate(d.getUTCDate() + days);
  return d.getUTCFullYear() + '-' + ('0' + (d.getUTCMonth() + 1)).slice(-2) + '-' + ('0' + d.getUTCDate()).slice(-2);
}
/* Cotacao USD/BRL AO VIVO (AwesomeAPI, sem chave). Fallback: R_FX (ou 5.1) se a chamada falhar. */
async function liveFx(env) {
  var fb = parseFloat(env && env.R_FX) || 5.1;
  try {
    var r = await fetch('https://economia.awesomeapi.com.br/json/last/USD-BRL', { headers: { 'Accept': 'application/json' } });
    var d = await r.json();
    var rate = (d && d.USDBRL) ? parseFloat(d.USDBRL.bid) : NaN;
    return (rate && rate > 0) ? rate : fb;
  } catch (e) { return fb; }
}
/* Envia mensagem no Telegram (se TG_TOKEN e TG_CHAT existirem). Silencioso em erro. */
async function sendTelegram(env, text, force, tokOverride, chatOverride) {
  try {
    /* Bot/chat ALTERNATIVO (ex.: canal só do rastreador de mudanças): passe tokOverride/chatOverride.
       Quando vem override, NÃO passa pelo silêncio global (é um canal dedicado, sempre envia). */
    var tok = tokOverride || env.TG_TOKEN;
    var chat = chatOverride || env.TG_CHAT;
    if (!tok || !chat) return;
    /* 🔇 SILÊNCIO GLOBAL do Telegram (pedido 02/12): as REGRAS continuam registradas no código, mas o robô
       NÃO manda NENHUM aviso no bot PRINCIPAL — EXCETO os chamados com force=true (hoje só o "> $150 sem venda").
       Pra reativar TODOS os avisos depois (quando recriar as regras): env R_SILENCE_TG='off'. */
    if (!tokOverride && !force && (env.R_SILENCE_TG || 'on') !== 'off') return;
    await fetch('https://api.telegram.org/bot' + tok + '/sendMessage', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text: text, disable_web_page_preview: true })
    });
  } catch (e) {}
}
function fj(url) { return fetch(url).then(function (r) { return r.json(); }); }
function fjPaged(url) {
  var all = [];
  function go(u) {
    return fj(u).then(function (d) {
      if (d && d.data && d.data.length) all = all.concat(d.data);
      if (d && d.paging && d.paging.next) return go(d.paging.next);
      return all;
    }).catch(function () { return all; });
  }
  return go(url);
}
function postForm(id, tk, params, _try) {
  _try = _try || 0;
  var body = new URLSearchParams();
  Object.keys(params).forEach(function (k) { body.append(k, params[k]); });
  body.append('access_token', tk);
  return fetch(API + '/' + id, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() })
    .then(function (r) { return r.json(); })
    .then(function (d) {
      if (d.error) {
        /* Erro transitorio do Meta ("unexpected error / retry later", code 2) -> 1 retry curto
           (1s). O cron de 5 min ja serve de retry maior; nao estouramos o tempo do Worker. */
        var msg = d.error.message || '';
        var transient = d.error.is_transient || d.error.code === 2 || /unexpected error|please (?:retry|try again)|temporar/i.test(msg);
        if (transient && _try < 1) { return new Promise(function (res) { setTimeout(res, 1000); }).then(function () { return postForm(id, tk, params, _try + 1); }); }
        throw new Error(msg + (d.error.error_user_msg ? ' - ' + d.error.error_user_msg : ''));
      }
      return d;
    });
}
/* fallback de token: tenta o preferido e cai pros outros */
function withTokenFallback(toks, preferred, fn) {
  var ord = []; if (preferred) ord.push(preferred);
  toks.forEach(function (t) { if (t && t !== preferred) ord.push(t); });
  var i = 0, lastErr = null;
  function attempt() {
    if (i >= ord.length) return Promise.reject(lastErr || new Error('sem token'));
    var tk = ord[i++];
    return fn(tk).then(function (r) { return { result: r, tk: tk }; }, function (e) { lastErr = e; return attempt(); });
  }
  return attempt();
}

/* ---------- motor de regras (igual dashboard) ---------- */
function daysLeftOf(c) {
  if (!c.stop_time) return 0;
  var s = typeof c.stop_time === 'number' ? new Date(c.stop_time * 1000) : new Date(c.stop_time);
  var t = new Date(); t.setHours(0, 0, 0, 0);
  var d = Math.ceil((s - t) / 86400000);
  return d > 0 ? d : 0;
}
function remainingOf(c) { return (parseFloat(c.lifetime_budget) / 100) - (c._spend || 0); }
function currentDailyOf(c) { var dl = daysLeftOf(c), r = remainingOf(c); return (dl > 0 && r > 0) ? r / dl : 0; }
function computeMood(camps) {
  var rev = 0, sp = 0;
  camps.forEach(function (c) { rev += (c._rev > 0 ? c._rev : (c._sales || 0) * 120); sp += c._spendToday || 0; }); /* receita REAL do RedTrack (fallback vendas×120) — não ×260 */
  var r = sp > 0 ? rev / sp : 0;
  return { roas: r, mood: r >= RULES.dayGood ? 'good' : (r >= RULES.dayOk ? 'normal' : 'bad') };
}
function suggestRule(c, mood) {
  var _nmU = (c.name || '').toUpperCase();
  /* CP_VALD (validada): FORA das regras de CORTAR/ROAS/pausa (01/08). O robo NAO mexe — Emerson gerencia MANUAL.
     So gera um AVISO 1x/dia no Telegram (ver run(): junta os key==='VALD' em valdList). CP_TST segue as regras normais. */
  if (_nmU.indexOf('VALD') >= 0) {
    var spV = c._spendToday || 0, salesV = c._sales || 0, roasV = spV > 0 ? ((c._rev > 0 ? c._rev : salesV * 120)) / spV : 0;
    return { action: 'VALD — gestão manual (robô só avisa 1x/dia)', key: 'VALD', target: null, newEnd: null, cpa: salesV > 0 ? spV / salesV : null, roas: roasV, sales: salesV, spend: spV };
  }
  var sp = c._spendToday || 0, sales = c._sales || 0;
  var rev = (c._rev > 0) ? c._rev : (sales * 120); /* receita REAL do RedTrack (fallback vendas×120) — não ×260 */
  var roas = sp > 0 ? rev / sp : 0;
  var cpa = sales > 0 ? sp / sales : Infinity;
  var rem = remainingOf(c);
  /* CORTAR = REDUZIR RITMO: empurra o termino p/ +cutDays (364 ~ 1 ano). diario ~ saldo/364.
     Freio GENTIL (sem catch-up/dump), o oposto do antigo limite de gasto (aposentado). */
  var cortarEnd = brDatePlus(RULES.cutDays);
  var cortarTarget = rem > 0 ? (rem / RULES.cutDays) : RULES.floorDaily;
  var curDaily = currentDailyOf(c); /* ritmo diario atual: ESCALAR/AUMENTAR NUNCA pode reduzir isso */
  var clk = c._clicks || 0, ic = c._ic || 0;
  var cpc = clk > 0 ? (sp / clk) : (sp > 0 ? Infinity : 0);
  var isActive = (c.effective_status || c.status || '').toUpperCase() === 'ACTIVE';
  var target = null;
  /* PAUSADA: vendeu com ROAS > pauseRoas(1,5) -> ATIVAR (so sugestao; robo NAO auto-ativa); senao PAUSADA. */
  if (!isActive) {
    if (sales >= 1 && roas > RULES.pauseRoas) return { action: 'ATIVAR (ROAS ' + roas.toFixed(2) + ' > ' + RULES.pauseRoas + ')', key: 'ATIVAR', target: null, newEnd: null, cpa: isFinite(cpa) ? cpa : null, roas: roas, sales: sales, spend: sp };
    return { action: 'PAUSADA', key: 'PAUSADA', target: null, newEnd: null, cpa: isFinite(cpa) ? cpa : null, roas: roas, sales: sales, spend: sp };
  }
  /* LEGADO: o mecanismo de LIMITE DE GASTO foi APOSENTADO. Se ainda houver cap (era antiga) em
     qualquer campanha, o robo REMOVE o limite (qualquer hora) p/ ela voltar a rodar sob o termino. */
  if (c._hasCap) {
    return { action: 'REMOVER LIMITE (mecanismo aposentado — de volta ao termino)', key: 'REMLIMITE_AUTO', target: null, newEnd: null, cpa: isFinite(cpa) ? cpa : null, roas: roas, sales: sales, spend: sp };
  }
  /* RESTAURAR: a ULTIMA mudanca de termino da campanha foi um CORTAR (+cutDays) e ela RECUPEROU
     (ROAS > restoreRoas 1,4) -> devolve o DIARIO que tinha ANTES do corte (dailyOld do historico).
     Vem ANTES do reset da manha p/ devolver o orcamento REAL (nao so os $120). */
  if ((c._cutPrevDaily || 0) > 0 && roas > RULES.restoreRoas && sp > RULES.limMinSpend && rem > 0) {
    var prevD = c._cutPrevDaily;
    var neR = brDatePlus(Math.max(1, Math.ceil(rem / prevD)));
    return { action: 'RESTAURAR diario p/ $' + Math.round(prevD) + ' (era antes do CORTAR — ROAS ' + roas.toFixed(2) + ' > ' + RULES.restoreRoas + ')', key: 'RESTAURAR', target: prevD, newEnd: neR, cpa: isFinite(cpa) ? cpa : null, roas: roas, sales: sales, spend: sp };
  }
  /* (O reset de orcamento virou AGENDA por horario — ver runBudgetSchedule() no run(), fora do suggestRule.) */
  /* AUMENTAR (so SUGESTAO — robo NAO auto-aplica): DEPOIS das aumHourBR(20h) BR, ROAS de HOJE >= pauseRoas(1,5)
     E ROAS dos ult. 7 dias > aumRoas7dMin(1,4) -> sugere subir o diario p/ aumMult(1,5)x o atual.
     <aumMaxSales(5) vendas: sempre. Campea (>=5 vendas): SO se nao houve aumento nos ult. aumCampeaDays(3) dias. */
  var _aumBase = brHour() >= RULES.aumHourBR && roas >= RULES.pauseRoas && (c._roas7d || 0) > RULES.aumRoas7dMin && sp > RULES.limMinSpend;
  var _incDays = c._lastIncDay ? Math.round((Date.parse(brDatePlus(0)) - Date.parse(c._lastIncDay)) / 86400000) : 9999;
  if (_aumBase && (sales < RULES.aumMaxSales || _incDays >= RULES.aumCampeaDays)) {
    var baseA = curDaily > 0 ? curDaily : Math.max(sp, RULES.floorDaily);
    var targetA = baseA * RULES.aumMult;
    var newEndA = (targetA && rem > 0) ? brDatePlus(Math.max(1, Math.ceil(rem / targetA))) : null;
    var _cmp = sales >= RULES.aumMaxSales ? ' campea s/ aumento ha ' + (_incDays >= 9999 ? 'nunca' : _incDays + 'd') + ',' : '';
    return { action: 'AUMENTAR diario p/ $' + Math.round(targetA) + ' (' + RULES.aumMult + 'x —' + _cmp + ' ROAS hoje ' + roas.toFixed(2) + ', 7d ' + (c._roas7d || 0).toFixed(2) + ', apos ' + RULES.aumHourBR + 'h)', key: 'AUMENTAR', target: targetA, newEnd: newEndA, cpa: isFinite(cpa) ? cpa : null, roas: roas, sales: sales, spend: sp };
  }
  /* SEM VENDA hoje (venda SO do RedTrack): gastou >= cutNoSaleSpend($100) -> CORTA (+cutDays 364d), 24h/dia. */
  if (sales === 0) {
    /* Venda vem SO do RedTrack. So corta se o RedTrack trouxe dados no ciclo (c._rtOk) — se a busca falhou,
       sales=0 e falso e cortaria todo mundo. NAO usa mais a compra do Meta como cross-check. */
    if (sp >= RULES.cutNoSaleSpend && c._rtOk) return { action: 'CORTAR (+' + RULES.cutDays + 'd — $' + Math.round(sp) + ' hoje SEM venda)', key: 'CORTAR', target: cortarTarget, newEnd: cortarEnd, cpa: null, roas: 0, sales: 0, spend: sp };
    return { action: 'COLETANDO', key: 'COLETANDO', target: null, newEnd: null, cpa: Infinity, roas: 0, sales: 0, spend: sp };
  }
  /* COM VENDA e menos de aumMaxSales(5) vendas: ROAS < pauseRoas(1,5) -> ACOMPANHAR (aviso ÚNICO; o robô NÃO
     pausa). Unificado em 01/10 (pedido do usuário): antes dividia em CORTAR(<1,4)+PAUSAR(1,4–1,7); agora avisa
     SÓ quando ROAS < 1,5, sem zona silenciosa. SEM venda (sales==0) segue no CORTAR lá em cima (sem alerta). */
  if (sales < RULES.aumMaxSales && sp > RULES.limMinSpend) {
    if (roas < RULES.pauseRoas && roas > RULES.critRoas) return { action: 'ROAS baixo — ACOMPANHAR (ROAS ' + roas.toFixed(2) + ' < ' + RULES.pauseRoas + ', ' + sales + ' venda). Avalie limitar no dash — o robô NÃO pausa.', key: 'PAUSAR', target: null, newEnd: null, cpa: isFinite(cpa) ? cpa : null, roas: roas, sales: sales, spend: sp }; /* ACOMPANHAR = 1,4 < ROAS < 1,5. ROAS <= critRoas(1,4) com >=2 vendas cai no alerta CRÍTICO separado */
  }
  /* CAMPEA: >= aumMaxSales(5) vendas -> NUNCA corta (gestao manual, robo nao freia). Escala se ROAS alto. */
  if (sales > RULES.aumMaxSales) return { action: 'MANTER (>' + RULES.aumMaxSales + ' vendas, ROAS ' + roas.toFixed(2) + ' — gestao manual)', key: 'MANTER', target: null, newEnd: null, cpa: isFinite(cpa) ? cpa : null, roas: roas, sales: sales, spend: sp };
  /* ROAS >= 1,5 mas fora da janela AUMENTAR (antes das 20h, ou 7d <= 1,4): MANTER (nao mexe). */
  return { action: 'MANTER (ROAS ' + roas.toFixed(2) + ', mantem orcamento)', key: 'MANTER', target: null, newEnd: null, cpa: isFinite(cpa) ? cpa : null, roas: roas, sales: sales, spend: sp };
}

/* Busca o gasto vitalicio NO NÍVEL DA CONTA (level=campaign): 1 chamada POR CONTA (nao por campanha).
   Isso derruba as chamadas de ~N campanhas p/ ~1 por conta -> evita o #17 "User request limit reached".
   Varias contas vao no mesmo Batch (cada subrequest conta contra a SUA conta). */
async function batchLifetimeSpend(camps, lifeRange) {
  camps.forEach(function (c) { c._spend = 0; });
  var acctTk = {};
  camps.forEach(function (c) { if (c._acctId) acctTk[c._acctId] = c._tk; });
  var byTk = {};
  Object.keys(acctTk).forEach(function (aid) { (byTk[acctTk[aid]] = byTk[acctTk[aid]] || []).push(aid); });
  var spendByCamp = {};
  for (var tk in byTk) {
    var accts = byTk[tk];
    for (var i = 0; i < accts.length; i += 50) {
      var chunk = accts.slice(i, i + 50);
      var batch = chunk.map(function (aid) { return { method: 'GET', relative_url: aid + '/insights?level=campaign&fields=campaign_id,spend&time_range=' + lifeRange + '&limit=500' }; });
      var body = new URLSearchParams();
      body.append('batch', JSON.stringify(batch));
      body.append('access_token', tk);
      try {
        var resp = await fetch(API + '/', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() });
        var arr = await resp.json();
        if (Array.isArray(arr)) arr.forEach(function (item) {
          try { var b = JSON.parse(item.body); (b.data || []).forEach(function (row) { if (row.campaign_id != null) spendByCamp[String(row.campaign_id)] = parseFloat(row.spend) || 0; }); } catch (e) {}
        });
      } catch (e) {}
    }
  }
  camps.forEach(function (c) { if (spendByCamp[String(c.id)] != null) c._spend = spendByCamp[String(c.id)]; });
}

/* GASTO de HOJE + cliques no LINK de hoje, por campanha (Meta Batch API, date_preset=today).
   GASTO = fonte confiavel = FACEBOOK/Meta (o custo do RedTrack estava errado). Popula c._metaToday
   e c._metaLinkClicks. Em LOTE (ate 50 ops/req) p/ nao estourar subrequests do Worker. */
/* Soma spend/clicks das HORAS (breakdown hourly no fuso da CONTA) que caem no DIA do BRASIL
   (00:00-23:59 BR = 03:00 UTC de hoje ate 03:00 UTC de amanha). local -> UTC: UTC = local - offset. */
function sumBrDayHourly(rows, brDate, offsetHours) {
  var startUTC = Date.parse(brDate + 'T03:00:00Z');
  var endUTC = startUTC + 24 * 3600 * 1000;
  var sp = 0, clk = 0;
  (rows || []).forEach(function (r) {
    var ld = r.date_start; if (!ld) return;
    var hb = r.hourly_stats_aggregated_by_advertiser_time_zone || '';
    var hh = parseInt(hb.slice(0, 2)); if (isNaN(hh)) hh = 0;
    var realUTC = Date.parse(ld + 'T' + ('0' + hh).slice(-2) + ':00:00Z') - offsetHours * 3600 * 1000;
    if (realUTC >= startUTC && realUTC < endUTC) { sp += parseFloat(r.spend) || 0; clk += parseInt(r.inline_link_clicks) || 0; }
  });
  return { spend: sp, clicks: clk };
}

async function batchTodayMeta(camps) {
  camps.forEach(function (c) { c._metaToday = 0; c._metaLinkClicks = 0; });
  var brToday = brDatePlus(0);
  var todayRange = encodeURIComponent(JSON.stringify({ since: brToday, until: brToday }));
  var wideRange = encodeURIComponent(JSON.stringify({ since: brDatePlus(-1), until: brDatePlus(1) }));
  var isBrTz = function (o) { return o == null || Number(o) === -3; };
  /* NÍVEL DA CONTA (level=campaign): 1 chamada por conta. Agrupa contas por token + fuso. */
  var acct = {};
  camps.forEach(function (c) { if (c._acctId) acct[c._acctId] = { tk: c._tk, off: c._acctOffset }; });
  var brByTk = {}, offByTk = {};
  Object.keys(acct).forEach(function (aid) {
    var a = acct[aid];
    if (isBrTz(a.off)) (brByTk[a.tk] = brByTk[a.tk] || []).push(aid);
    else (offByTk[a.tk] = offByTk[a.tk] || []).push({ aid: aid, off: a.off });
  });
  var tByCamp = {}; /* campaign_id -> {spend, clicks} */
  /* 1) contas BR (ou fuso desconhecido): insight da conta na data BR. */
  for (var tk in brByTk) {
    var accts = brByTk[tk];
    for (var i = 0; i < accts.length; i += 50) {
      var chunk = accts.slice(i, i + 50);
      var batch = chunk.map(function (aid) { return { method: 'GET', relative_url: aid + '/insights?level=campaign&fields=campaign_id,spend,inline_link_clicks&time_range=' + todayRange + '&limit=500' }; });
      var body = new URLSearchParams(); body.append('batch', JSON.stringify(batch)); body.append('access_token', tk);
      try {
        var resp = await fetch(API + '/', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() });
        var arr = await resp.json();
        if (Array.isArray(arr)) arr.forEach(function (item) {
          try { var b = JSON.parse(item.body); (b.data || []).forEach(function (row) { if (row.campaign_id != null) tByCamp[String(row.campaign_id)] = { spend: parseFloat(row.spend) || 0, clicks: parseInt(row.inline_link_clicks) || 0 }; }); } catch (e) {}
        });
      } catch (e) {}
    }
  }
  /* 2) contas em OUTRO fuso: insight da conta com breakdown por HORA -> soma as horas que caem no dia BR. */
  for (var tk2 in offByTk) {
    var list2 = offByTk[tk2];
    for (var k = 0; k < list2.length; k += 25) {
      var chunk2 = list2.slice(k, k + 25);
      var batchO = chunk2.map(function (o) { return { method: 'GET', relative_url: o.aid + '/insights?level=campaign&fields=campaign_id,spend,inline_link_clicks&time_increment=1&breakdowns=hourly_stats_aggregated_by_advertiser_time_zone&time_range=' + wideRange + '&limit=500' }; });
      var bodyO = new URLSearchParams(); bodyO.append('batch', JSON.stringify(batchO)); bodyO.append('access_token', tk2);
      try {
        var respO = await fetch(API + '/', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: bodyO.toString() });
        var arrO = await respO.json();
        if (Array.isArray(arrO)) arrO.forEach(function (item, idx) {
          var off = chunk2[idx].off;
          try {
            var b = JSON.parse(item.body); var rowsByC = {};
            (b.data || []).forEach(function (row) { var id = String(row.campaign_id); (rowsByC[id] = rowsByC[id] || []).push(row); });
            Object.keys(rowsByC).forEach(function (id) { var agg = sumBrDayHourly(rowsByC[id], brToday, Number(off)); tByCamp[id] = { spend: agg.spend, clicks: agg.clicks }; });
          } catch (e) {}
        });
      } catch (e) {}
    }
  }
  camps.forEach(function (c) { var t = tByCamp[String(c.id)]; if (t) { c._metaToday = t.spend; c._metaLinkClicks = t.clicks; } });
}

/* Busca os CONJUNTOS (ad sets) de cada campanha em LOTE (Batch API): id, status e limite atual
   (lifetime_spend_cap). Popula c._adsets e c._hasCap (>=1 conjunto com limite = campanha ja limitada). */
async function batchAdsetCaps(camps) {
  var byTk = {};
  camps.forEach(function (c) { c._adsets = []; c._hasCap = false; (byTk[c._tk] = byTk[c._tk] || []).push(c); });
  for (var tk in byTk) {
    var list = byTk[tk];
    for (var i = 0; i < list.length; i += 50) {
      var chunk = list.slice(i, i + 50);
      var batch = chunk.map(function (c) { return { method: 'GET', relative_url: c.id + '/adsets?fields=id,effective_status,lifetime_spend_cap,bid_amount&limit=50' }; });
      var body = new URLSearchParams();
      body.append('batch', JSON.stringify(batch));
      body.append('access_token', tk);
      try {
        var resp = await fetch(API + '/', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() });
        var arr = await resp.json();
        if (Array.isArray(arr)) {
          arr.forEach(function (item, idx) {
            var c = chunk[idx];
            try {
              var b = JSON.parse(item.body); var sets = b.data || [];
              c._adsets = sets;
              /* LIMITADA? Teste pelo GASTO, nao pelo orcamento: um teto so LIMITA se estiver perto do que a
                 campanha ja gastou (o robo trava em ~1,33x). Teto muito acima do gasto nao trava nada. */
              var sumCaps = 0, anyCap = false;
              sets.forEach(function (s) {
                var cap = (s.lifetime_spend_cap != null) ? +s.lifetime_spend_cap : 0;
                if (cap > 0) { anyCap = true; sumCaps += cap / 100; }
              });
              c._hasCap = anyCap && sumCaps < Math.max((c._spend || 0) * 2, 20);
            } catch (e) { c._adsets = []; c._hasCap = false; }
          });
        }
      } catch (e) {}
    }
  }
}

/* VIRADA DO DIA: remove o limite de gasto de TODAS as campanhas limitadas (setando o cap dos conjuntos
   = orcamento vitalicio da campanha = sem limite na pratica), p/ rodarem de novo no dia novo. Em LOTE
   (Batch API, POST) p/ nao estourar subrequests. Devolve quantos conjuntos foram liberados. */
async function removeCapsForNewDay(camps) {
  var byTk = {}, count = 0;
  camps.forEach(function (c) {
    if (!c._hasCap) return;
    var lb = parseInt(c.lifetime_budget) || 0;
    if (lb <= 0) return; /* sem orcamento vitalicio: nao mexe */
    (c._adsets || []).forEach(function (s) {
      var cap = (s.lifetime_spend_cap != null) ? +s.lifetime_spend_cap : 0;
      if (cap > 0) { (byTk[c._tk] = byTk[c._tk] || []).push({ id: s.id, val: lb }); }
    });
  });
  for (var tk in byTk) {
    var ops = byTk[tk];
    for (var i = 0; i < ops.length; i += 50) {
      var chunk = ops.slice(i, i + 50);
      var batch = chunk.map(function (o) { return { method: 'POST', relative_url: String(o.id), body: 'lifetime_spend_cap=' + o.val }; });
      try {
        var body = new URLSearchParams();
        body.append('batch', JSON.stringify(batch));
        body.append('access_token', tk);
        await fetch(API + '/', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() });
        count += chunk.length;
      } catch (e) {}
    }
  }
  /* marca em memoria como nao-limitadas p/ rodarem normal ja neste ciclo */
  camps.forEach(function (c) { if (c._hasCap) c._hasCap = false; });
  return count;
}

/* ---------- coleta dados (Meta + RedTrack) ---------- */
async function collect(env) {
  var tokens = JSON.parse(env.META_TOKENS || '[]');
  var map = {};
  for (var ti = 0; ti < tokens.length; ti++) {
    var list = await fjPaged(API + '/me/adaccounts?fields=name,account_status,timezone_offset_hours_utc,timezone_name&limit=100&access_token=' + tokens[ti]);
    list.forEach(function (a) { var id = a.id.replace('act_', ''); if (!map[id]) { map[id] = a; map[id]._tk = tokens[ti]; } });
  }
  /* Mapa de status atual (p/ resetar o "ja avisei" quando a conta volta a ativa). */
  ACCT_STATUS = {}; Object.keys(map).forEach(function (id) { ACCT_STATUS[id] = map[id].account_status; });
  /* CONTAS BLOQUEADAS (account_status 2 = DISABLED) que GASTARAM nos ultimos 7 dias.
     Gasto 7d em LOTE (Batch API) p/ nao estourar subrequests (pode haver dezenas de contas status 2). */
  BLOCKED = [];
  var blk = Object.values(map).filter(function (a) { return a.account_status === 2; });
  var byTkB = {}; blk.forEach(function (a) { (byTkB[a._tk] = byTkB[a._tk] || []).push(a); });
  for (var tkB in byTkB) {
    var listB = byTkB[tkB];
    for (var iB = 0; iB < listB.length; iB += 50) {
      var chunkB = listB.slice(iB, iB + 50);
      var batchB = chunkB.map(function (a) { return { method: 'GET', relative_url: a.id + '/insights?fields=spend&date_preset=last_7d&level=account' }; });
      try {
        var bodyB = new URLSearchParams(); bodyB.append('batch', JSON.stringify(batchB)); bodyB.append('access_token', tkB);
        var respB = await fetch(API + '/', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: bodyB.toString() });
        var arrB = await respB.json();
        if (Array.isArray(arrB)) arrB.forEach(function (item, idx) {
          var a = chunkB[idx], sp7 = 0;
          try { var bb = JSON.parse(item.body); sp7 = (bb.data && bb.data[0]) ? parseFloat(bb.data[0].spend) || 0 : 0; } catch (e) {}
          if (sp7 > 0) BLOCKED.push({ id: a.id.replace('act_', ''), name: a.name || a.id, spend7d: Math.round(sp7) });
        });
      } catch (e) {}
    }
  }
  var accounts = Object.values(map).filter(function (acc) { var an = (acc.name || '').toLowerCase(); return an.indexOf('effective 01') < 0 && an.indexOf('origin') < 0 && an.indexOf('hhh hhh') < 0; });
  /* CONTAS ATIVAS (status 1) COM ATIVIDADE nos ultimos 7 dias — o RESET de orcamento SO mexe nelas.
     Gasto 7d em LOTE (Batch API) por token. ACCT_ACTIVE_7D[acc.id] = true se gastou > 0 nos ult. 7 dias. */
  ACCT_ACTIVE_7D = {};
  var act1 = accounts.filter(function (a) { return a.account_status === 1; });
  var byTkA = {}; act1.forEach(function (a) { (byTkA[a._tk] = byTkA[a._tk] || []).push(a); });
  for (var tkA in byTkA) {
    var listA = byTkA[tkA];
    for (var iA = 0; iA < listA.length; iA += 50) {
      var chunkA = listA.slice(iA, iA + 50);
      var batchA = chunkA.map(function (a) { return { method: 'GET', relative_url: a.id + '/insights?fields=spend&date_preset=last_7d&level=account' }; });
      try {
        var bodyA = new URLSearchParams(); bodyA.append('batch', JSON.stringify(batchA)); bodyA.append('access_token', tkA);
        var respA = await fetch(API + '/', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: bodyA.toString() });
        var arrA = await respA.json();
        if (Array.isArray(arrA)) arrA.forEach(function (item, idx) {
          var a = chunkA[idx], sp7 = 0;
          try { var ba = JSON.parse(item.body); sp7 = (ba.data && ba.data[0]) ? parseFloat(ba.data[0].spend) || 0 : 0; } catch (e) {}
          if (sp7 > 0) ACCT_ACTIVE_7D[a.id] = true;
        });
      } catch (e) {}
    }
  }
  var camps = [];
  DAILY_CAMPS = [];
  // Lista campanhas de TODAS as contas em LOTE por token (Meta Batch API) — poucos subrequests.
  var rel = 'campaigns?fields=name,status,effective_status,lifetime_budget,daily_budget,stop_time&effective_status=' + encodeURIComponent('["ACTIVE","PAUSED","IN_PROCESS","WITH_ISSUES"]') + '&limit=100';
  var accByTk = {};
  accounts.forEach(function (acc) { (accByTk[acc._tk] = accByTk[acc._tk] || []).push(acc); });
  for (var tk in accByTk) {
    var alist = accByTk[tk];
    for (var j = 0; j < alist.length; j += 50) {
      var achunk = alist.slice(j, j + 50);
      var bb = achunk.map(function (acc) { return { method: 'GET', relative_url: acc.id + '/' + rel }; });
      var body0 = new URLSearchParams(); body0.append('batch', JSON.stringify(bb)); body0.append('access_token', tk);
      try {
        var resp0 = await fetch(API + '/', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body0.toString() });
        var arr0 = await resp0.json();
        if (Array.isArray(arr0)) {
          arr0.forEach(function (item, idx) {
            var acc = achunk[idx], cs = [];
            try { var b = JSON.parse(item.body); cs = b.data || []; } catch (e) {}
            cs.forEach(function (c) {
              var es = (c.effective_status || c.status || '').toUpperCase();
              if (es === 'DELETED' || es === 'ARCHIVED') return;
              var isCbo = c.name && c.name.toUpperCase().indexOf('CBO') >= 0 && c.name.toUpperCase().indexOf('SUBSTITUIDA') < 0 && c.name.toUpperCase().indexOf('MORTA') < 0;
              if (isCbo && c.lifetime_budget) {
                c._tk = acc._tk; c._acctStatus = acc.account_status; c._acctId = acc.id; c._acctOffset = acc.timezone_offset_hours_utc; camps.push(c);
              } else if (isCbo && c.daily_budget) {
                /* CBO de orcamento DIARIO: fora do motor de regras; entra so p/ o ALERTA de metricas caras. */
                c._tk = acc._tk; c._acctStatus = acc.account_status; c._acctId = acc.id; c._acctOffset = acc.timezone_offset_hours_utc; DAILY_CAMPS.push(c);
              }
            });
          });
        }
      } catch (e) {}
    }
  }
  // manter contas ativas OU com campanha ativa
  var keep = {};
  camps.forEach(function (c) { if (c._acctStatus === 1 || (c.effective_status || '').toUpperCase() === 'ACTIVE') keep[c._acctId] = true; });
  camps = camps.filter(function (c) { return keep[c._acctId]; });

  // GASTO de hoje = FACEBOOK/Meta (fonte confiavel). Gasto VITALICIO (saldo/remaining) tbm do Meta.
  camps.forEach(function (c) { c._spendToday = 0; c._spend = 0; c._adsets = []; c._hasCap = false; });
  var sinceLife = new Date(); sinceLife.setMonth(sinceLife.getMonth() - 36);
  var lifeRange = encodeURIComponent(JSON.stringify({ since: sinceLife.toISOString().split('T')[0], until: brDatePlus(0) }));
  await batchLifetimeSpend(camps, lifeRange);
  /* Conjuntos + limite de gasto atual — SÓ das ATIVAS (pausadas nao precisam; o cap/LIMITAR so vale p/ ativa).
     Menos chamadas por conta = evita o #17. As pausadas ficam com _adsets=[]/_hasCap=false (ja inicializados). */
  await batchAdsetCaps(camps.filter(function (c) { return (c.effective_status || c.status || '').toUpperCase() === 'ACTIVE'; }));
  /* GASTO de HOJE + cliques no link, direto do Meta (inclui os CBO DIARIOS, p/ o alerta de metricas caras). */
  await batchTodayMeta(camps.concat(DAILY_CAMPS));

  // Cambio USD/BRL AO VIVO (AwesomeAPI); fallback R_FX. Converte o custo do RedTrack (R$) em US$.
  var fx = await liveFx(env);
  // vendas de hoje (RedTrack, por sub3 = campaign_id)
  DIAG = { rtTokenSet: !!env.RT_TOKEN, metaTokens: JSON.parse(env.META_TOKENS || '[]').length, tg: !!(env.TG_TOKEN && env.TG_CHAT), today: brDatePlus(0), fx: fx, camps: camps.length };
  if (env.RT_TOKEN) {
    var pType = env.RT_PTYPE || '1';
    var url = RT_API + '/report?api_key=' + encodeURIComponent(env.RT_TOKEN) + '&group=sub3&date_from=' + brDatePlus(0) + '&date_to=' + brDatePlus(0) + '&per=1000';
    var d = {};
    try {
      var resp = await fetch(url, { headers: { 'Accept': 'application/json', 'User-Agent': 'Mozilla/5.0 (compatible; CBORobo/1.0)' } });
      DIAG.rtHttp = resp.status;
      d = await resp.json();
    } catch (e) { DIAG.rtFetchErr = String((e && e.message) || e); d = {}; }
    var rows = d.items || d.data || d.report || (Array.isArray(d) ? d : []);
    DIAG.rtRows = Array.isArray(rows) ? rows.length : 0;
    DIAG.rtError = (d && d.error) ? (d.error.message || JSON.stringify(d.error)) : null;
    DIAG.rtSampleKeys = (Array.isArray(rows) && rows[0]) ? Object.keys(rows[0]).slice(0, 30).join(',') : '';
    DIAG.rtSampleSub3 = (Array.isArray(rows) && rows[0]) ? rows[0].sub3 : null;
    /* amostra dos campos de RECEITA do RedTrack (p/ diagnosticar se _rev vem do campo certo — comissão variável). */
    if (Array.isArray(rows) && rows[0]) { var _sr = rows[0]; var _rk = {}; Object.keys(_sr).forEach(function (k) { if (/revenue|payout|conversion_revenue|sum/i.test(k)) _rk[k] = _sr[k]; }); DIAG.rtSampleRev = _rk; }
    /* fx (cambio ao vivo) ja definido no inicio da collect. */
    var pickNum = function(o, ks){ for (var i=0;i<ks.length;i++){ var v=o[ks[i]]; if (v!=null && v!=='' && !isNaN(parseFloat(v))) return parseFloat(v); } return 0; };
    /* RECEITA: pega a 1a POSITIVA (o campo `revenue` do RedTrack vem SEMPRE 0; o valor real/variável está em
       total_revenue / revenuetype{N}). pickNum não serve aqui porque aceitaria o 0 de `revenue`. */
    var pickPos = function(o, ks){ for (var i=0;i<ks.length;i++){ var v=parseFloat(o[ks[i]]); if (isFinite(v) && v>0) return v; } return 0; };
    var icType = env.RT_ICTYPE || '2';
    var by = {}, byCost = {}, byClicks = {}, byIC = {}, byRev = {};
    (Array.isArray(rows) ? rows : []).forEach(function (row) {
      if (row.sub3 != null) {
        /* Vendas = convtype{N}; se 0, cai pra 'approved' (algumas contas usam esse campo). */
        var s = parseInt(row['convtype' + pType]) || 0;
        if (!s) s = parseInt(row.approved) || 0;
        by[String(row.sub3)] = s;
        byCost[String(row.sub3)] = pickNum(row, ['cost','total_cost','spend','ad_cost']);
        byClicks[String(row.sub3)] = pickNum(row, ['clicks']);
        byIC[String(row.sub3)] = parseInt(row['convtype' + icType]) || 0;
        byRev[String(row.sub3)] = pickPos(row, ['total_revenue', 'revenuetype' + pType, 'revenue']); /* receita REAL VARIÁVEL (USD): total_revenue/revenuetype — NÃO o `revenue` que vem 0 */
      }
    });
    /* RedTrack fica SO p/ VENDAS e IC. GASTO e CLIQUES (de link) vem do Meta (batchTodayMeta).
       _rtOk = a busca do RedTrack SUCEDEU (HTTP 200, sem erro de API/rede). Se sucedeu, venda=0 e REAL e o
       robo PODE cortar sem-venda MESMO com 0 linhas. Só NAO corta se a busca FALHOU (429/5xx/erro/rede).
       BUG CORRIGIDO 01/08 (madrugada): antes exigia rows.length>0 — de madrugada, quando NAO havia venda em
       NENHUMA campanha, o relatorio vinha vazio (0 linhas, HTTP 200) e o robo NUNCA cortava as que queimavam
       sem vender a noite toda. Relatorio vazio com 200 = genuinamente 0 venda -> deve cortar. */
    var rtOk = (DIAG.rtHttp === 200) && !DIAG.rtFetchErr && !d.error;
    DIAG.rtOk = rtOk;
    var applyRt = function (c) {
      c._sales = by[String(c.id)] || 0;
      c._ic = byIC[String(c.id)] || 0;
      c._rev = byRev[String(c.id)] || 0;      /* receita REAL do RedTrack (USD) — p/ ROAS do alerta crítico */
      c._rtOk = rtOk;
      c._spendToday = c._metaToday || 0;      /* GASTO = Meta */
      c._clicks = c._metaLinkClicks || 0;     /* CLIQUES = cliques no link do Meta */
    };
    camps.forEach(applyRt);
    DAILY_CAMPS.forEach(applyRt);
  } else {
    /* Sem RedTrack: sem vendas/IC (rtOk=false -> nao corta ninguem por "sem venda"), Meta segue no gasto. */
    camps.forEach(function (c) { c._sales = 0; c._ic = 0; c._rtOk = false; c._spendToday = c._metaToday || 0; c._clicks = c._metaLinkClicks || 0; });
    DAILY_CAMPS.forEach(function (c) { c._sales = 0; c._ic = 0; c._rtOk = false; c._spendToday = c._metaToday || 0; c._clicks = c._metaLinkClicks || 0; });
  }
  /* ROAS dos ULTIMOS 7 DIAS por campanha (RedTrack group=sub3) — so p/ a sugestao AUMENTAR (apos 20h).
     CACHE em KV por roas7dTtlMin(60) min: a janela de 7 dias muda devagar, e o RedTrack devolve 429
     ("Too many requests") se pedirmos 2x por ciclo a cada 5 min. Em 429/erro, cai no cache antigo. */
  camps.forEach(function (c) { c._roas7d = 0; });
  if (env.RT_TOKEN) {
    var ttl7 = (RULES.roas7dTtlMin || 60) * 60000;
    var cache7 = null;
    try { var raw7 = await env.RULES_KV.get('roas7d'); if (raw7) cache7 = JSON.parse(raw7); } catch (e) {}
    var useCache = function (tag) {
      if (cache7 && cache7.m) { camps.forEach(function (c) { c._roas7d = cache7.m[String(c.id)] || 0; }); DIAG.rt7dCache = tag; return true; }
      return false;
    };
    if (cache7 && cache7.t && (Date.now() - cache7.t) < ttl7 && cache7.m) {
      useCache('hit(' + Math.round((Date.now() - cache7.t) / 60000) + 'min)');
    } else {
      try {
        var pType7 = env.RT_PTYPE || '1';
        var url7 = RT_API + '/report?api_key=' + encodeURIComponent(env.RT_TOKEN) + '&group=sub3&date_from=' + brDatePlus(-6) + '&date_to=' + brDatePlus(0) + '&per=1000';
        var resp7 = await fetch(url7, { headers: { 'Accept': 'application/json', 'User-Agent': 'Mozilla/5.0 (compatible; CBORobo/1.0)' } });
        DIAG.rt7dHttp = resp7.status;
        DIAG.rt7dRange = brDatePlus(-6) + '..' + brDatePlus(0);
        var txt7 = await resp7.text();
        var d7 = null;
        try { d7 = JSON.parse(txt7); } catch (e2) { DIAG.rt7dParseErr = String((e2 && e2.message) || e2); }
        var rows7 = (d7 && (d7.items || d7.data || d7.report)) || (Array.isArray(d7) ? d7 : []);
        DIAG.rt7dRows = Array.isArray(rows7) ? rows7.length : 0;
        if (DIAG.rt7dRows) {
          var map7 = {};
          rows7.forEach(function (row) {
            if (row.sub3 == null) return;
            var s7 = parseInt(row['convtype' + pType7]) || parseInt(row.approved) || 0;
            var cst7 = 0; ['cost', 'total_cost', 'spend', 'ad_cost'].forEach(function (k) { if (!cst7 && row[k] != null && row[k] !== '') cst7 = parseFloat(row[k]) || 0; });
            /* RedTrack já em USD: NÃO divide por fx. ROAS = receita REAL / custo. SEM valor fixo: usa
               total_revenue/revenuetype (o `revenue` vem 0). */
            var rev7 = parseFloat(row.total_revenue) || parseFloat(row['revenuetype' + pType7]) || parseFloat(row.revenue) || 0;
            if (cst7 > 0) { map7[String(row.sub3)] = rev7 / cst7; }
          });
          camps.forEach(function (c) { c._roas7d = map7[String(c.id)] || 0; });
          try { await env.RULES_KV.put('roas7d', JSON.stringify({ t: Date.now(), m: map7 })); } catch (e) {}
          DIAG.rt7dCache = 'refresh';
        } else {
          DIAG.rt7dRaw = String(txt7).slice(0, 200); /* ex: 429 "Too many requests" */
          useCache('stale-fallback');
        }
      } catch (e) {
        DIAG.rt7dErr = String((e && e.message) || e);
        useCache('stale-fallback');
      }
    }
  }
  /* ROAS dos ULTIMOS 3 DIAS por campanha (RedTrack group=sub3) — p/ a régua de sem-venda da MADRUGADA
     (pedido 01/12): campanha com ROAS 3d > limiar ganha mais fôlego ($60) antes de pausar sem venda.
     SÓ busca na madrugada (brHour < R_RR_NIGHT_END, default 8) — de dia a régua é $50 e _roas3d não é
     usado, então não gasta chamada RedTrack nem escrita KV à toa. Cache KV `roas3d` 60min; 429/erro → cache. */
  camps.forEach(function (c) { c._roas3d = 0; });
  var _ne3 = parseInt(env.R_RR_NIGHT_END); if (!isFinite(_ne3)) _ne3 = 8;
  if (env.RT_TOKEN && brHour() < _ne3) {
    var ttl3 = (RULES.roas7dTtlMin || 60) * 60000;
    var cache3 = null;
    try { var raw3 = await env.RULES_KV.get('roas3d'); if (raw3) cache3 = JSON.parse(raw3); } catch (e) {}
    var useCache3 = function (tag) {
      if (cache3 && cache3.m) { camps.forEach(function (c) { c._roas3d = cache3.m[String(c.id)] || 0; }); DIAG.rt3dCache = tag; return true; }
      return false;
    };
    if (cache3 && cache3.t && (Date.now() - cache3.t) < ttl3 && cache3.m) {
      useCache3('hit(' + Math.round((Date.now() - cache3.t) / 60000) + 'min)');
    } else {
      try {
        var pType3 = env.RT_PTYPE || '1';
        var url3 = RT_API + '/report?api_key=' + encodeURIComponent(env.RT_TOKEN) + '&group=sub3&date_from=' + brDatePlus(-2) + '&date_to=' + brDatePlus(0) + '&per=1000';
        var resp3 = await fetch(url3, { headers: { 'Accept': 'application/json', 'User-Agent': 'Mozilla/5.0 (compatible; CBORobo/1.0)' } });
        DIAG.rt3dHttp = resp3.status;
        DIAG.rt3dRange = brDatePlus(-2) + '..' + brDatePlus(0);
        var txt3 = await resp3.text();
        var d3 = null;
        try { d3 = JSON.parse(txt3); } catch (e2) { DIAG.rt3dParseErr = String((e2 && e2.message) || e2); }
        var rows3 = (d3 && (d3.items || d3.data || d3.report)) || (Array.isArray(d3) ? d3 : []);
        DIAG.rt3dRows = Array.isArray(rows3) ? rows3.length : 0;
        if (DIAG.rt3dRows) {
          var map3 = {};
          rows3.forEach(function (row) {
            if (row.sub3 == null) return;
            var cst3 = 0; ['cost', 'total_cost', 'spend', 'ad_cost'].forEach(function (k) { if (!cst3 && row[k] != null && row[k] !== '') cst3 = parseFloat(row[k]) || 0; });
            var rev3 = parseFloat(row.total_revenue) || parseFloat(row['revenuetype' + pType3]) || parseFloat(row.revenue) || 0;
            if (cst3 > 0) { map3[String(row.sub3)] = rev3 / cst3; }
          });
          camps.forEach(function (c) { c._roas3d = map3[String(c.id)] || 0; });
          try { await env.RULES_KV.put('roas3d', JSON.stringify({ t: Date.now(), m: map3 })); } catch (e) {}
          DIAG.rt3dCache = 'refresh';
        } else {
          DIAG.rt3dRaw = String(txt3).slice(0, 200);
          useCache3('stale-fallback');
        }
      } catch (e) {
        DIAG.rt3dErr = String((e && e.message) || e);
        useCache3('stale-fallback');
      }
    }
  }
  return camps;
}

/* ---------- aplicar (só em APPLY_MODE=live) ---------- */
async function applyChange(c, tokens, newEnd) {
  var endIso = newEnd + 'T23:59:00-03:00';
  var endTs = Math.floor(new Date(endIso).getTime() / 1000);
  /* So o stop_time muda o ritmo da CBO; NAO reenviamos lifetime_budget (redundante e gatilho de erro). */
  var campParams = { stop_time: String(endTs) };
  async function postCamp() { await withTokenFallback(tokens, c._tk, function (tk) { return postForm(c.id, tk, campParams); }).catch(function () {}); }
  async function postSets() {
    var setsR = await withTokenFallback(tokens, c._tk, function (tk) { return fj(API + '/' + c.id + '/adsets?fields=id&limit=200&access_token=' + tk).then(function (r) { if (r.error) throw new Error(r.error.message); return r; }); }).catch(function () { return { result: {} }; });
    var sets = (setsR.result && setsR.result.data) || [];
    for (var i = 0; i < sets.length; i++) {
      await withTokenFallback(tokens, c._tk, function (tk) { return postForm(sets[i].id, tk, { end_time: endIso }); }).catch(function () {});
    }
  }
  /* CBO: campanha e conjuntos ficam travados na mesma data. ESTENDER (data pra frente) precisa subir o teto
     na CAMPANHA primeiro, depois os conjuntos. ENCURTAR (data pra tras): conjuntos primeiro, depois campanha. */
  var oldDay = null; try { if (c.stop_time) { var _so = (typeof c.stop_time === 'number') ? new Date(c.stop_time * 1000) : new Date(c.stop_time); oldDay = _so.toISOString().split('T')[0]; } } catch (e) {}
  var extend = !oldDay || newEnd > oldDay;
  if (extend) { await postCamp(); await postSets(); await postCamp(); }
  else { await postSets(); await postCamp(); }
}

/* Aplica LIMITE DE GASTO (lifetime_spend_cap) nos conjuntos ATIVOS = soft-stop (NAO pausa, nao reseta aprendizado).
   folga = limCap - gasto de hoje, dividida entre os conjuntos; cada conjunto: gasto vitalicio DELE + fatia.
   Soma dos caps = gasto vitalicio da campanha + folga -> campanha nao passa de ~limCap hoje.
   Cada cap >= gasto do proprio conjunto (senao o Facebook REJEITA). Valores em CENTAVOS. */
async function applySpendCap(c, tokens, todaySpend, limCap) {
  var active = (c._adsets || []).filter(function (s) { return (s.effective_status || '').toUpperCase() === 'ACTIVE'; });
  if (!active.length) return false;
  /* gasto vitalicio POR conjunto (fresco, Batch API) — o Facebook exige cap >= isso. */
  var sinceLife = new Date(); sinceLife.setMonth(sinceLife.getMonth() - 36);
  var lifeRange = encodeURIComponent(JSON.stringify({ since: sinceLife.toISOString().split('T')[0], until: brDatePlus(0) }));
  var batch = active.map(function (s) { return { method: 'GET', relative_url: s.id + '/insights?fields=spend&time_range=' + lifeRange }; });
  var byLife = {};
  try {
    var r = await withTokenFallback(tokens, c._tk, function (tk) {
      var b = new URLSearchParams(); b.append('batch', JSON.stringify(batch)); b.append('access_token', tk);
      return fetch(API + '/', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: b.toString() }).then(function (x) { return x.json(); });
    });
    var arr = r.result;
    if (!Array.isArray(arr)) return false;
    arr.forEach(function (item, idx) { try { var bb = JSON.parse(item.body); byLife[active[idx].id] = (bb.data && bb.data[0]) ? parseFloat(bb.data[0].spend) || 0 : 0; } catch (e) { byLife[active[idx].id] = 0; } });
  } catch (e) { return false; }
  var headroom = Math.max(0, limCap - todaySpend);
  var share = headroom / active.length;
  var okAny = false;
  for (var i = 0; i < active.length; i++) {
    var life = byLife[active[i].id] || 0;
    var capCents = Math.round(life * 100) + Math.max(1, Math.round(share * 100)); /* >= gasto do conjunto + fatia da folga */
    var adId = active[i].id;
    /* Aplica no conjunto usando SO o token da campanha. Se recusar por estar abaixo do minimo,
       LE o minimo da msg e repete com ele (com margem) — ate 3x (o minimo sobe conforme o gasto cresce). */
    var okThis = false, capV = capCents, measured = false;
    for (var t = 0; t < 4 && !okThis; t++) {
      try {
        await postForm(adId, c._tk, { lifetime_spend_cap: capV });
        okThis = true; okAny = true;
      } catch (eC) {
        var mn = metaMinCapCents(eC && eC.message);
        if (!measured && mn) { /* MEDICAO 1x por conjunto: gasto -> minimo (confirmar fator no /run). */
          try { DIAG.capMins = DIAG.capMins || []; if (DIAG.capMins.length < 20) DIAG.capMins.push({ ad: adId, gasto: +life.toFixed(2), min: +(mn / 100).toFixed(2), fator: life > 0 ? +((mn / 100) / life).toFixed(3) : null }); } catch (e3) {}
          measured = true;
        }
        if (mn && mn > capV) { capV = mn; continue; } /* tenta de novo com o minimo (+margem ja embutida) */
        break; /* erro que nao e "minimo" -> desiste desse conjunto */
      }
    }
  }
  return okAny;
}

/* Le o MINIMO que o Facebook exige quando recusa um lifetime_spend_cap baixo
   ("...deve ser de pelo menos US$92,92") -> centavos com MARGEM (+3% e +$1), pois o gasto cresce
   entre ler e aplicar. pt-BR e en. 0 se nao achar. */
function metaMinCapCents(msg) {
  msg = String(msg || '');
  var m = msg.match(/pelo menos[^\d]*([\d.,]+)/i) || msg.match(/at least[^\d]*([\d.,]+)/i) || msg.match(/US?\$\s*([\d.,]+)/);
  if (!m) return 0;
  var num = m[1];
  if (num.indexOf(',') >= 0) num = num.replace(/\./g, '').replace(',', '.');
  var v = parseFloat(num);
  if (!isFinite(v) || v <= 0) return 0;
  return Math.ceil(v * 100 * 1.03) + 100;
}

/* Vendas de ONTEM por campanha (RedTrack group=sub3, date = ontem BR). Usado nos slots escalonados. */
async function fetchYesterdaySales(env) {
  var map = {};
  if (!env.RT_TOKEN) return map;
  try {
    var pType = env.RT_PTYPE || '1';
    var y = brDatePlus(-1);
    var url = RT_API + '/report?api_key=' + encodeURIComponent(env.RT_TOKEN) + '&group=sub3&date_from=' + y + '&date_to=' + y + '&per=1000';
    var resp = await fetch(url, { headers: { 'Accept': 'application/json', 'User-Agent': 'Mozilla/5.0 (compatible; CBORobo/1.0)' } });
    var d = await resp.json();
    var rows = d.items || d.data || d.report || (Array.isArray(d) ? d : []);
    (Array.isArray(rows) ? rows : []).forEach(function (row) {
      if (row.sub3 == null) return;
      var s = parseInt(row['convtype' + pType]) || parseInt(row.approved) || 0;
      map[String(row.sub3)] = s;
    });
  } catch (e) {}
  return map;
}

/* CONTAS com ATIVIDADE nos ultimos 7 dias (gasto > 0). Batch de insights por token (date_preset=last_7d).
   Usado p/ o reset SO mexer em conta que rodou recentemente (ignora conta parada/desativada). */
async function accounts7dActive(camps, prefTk) {
  var byTk = {}, active = {};
  (camps || []).forEach(function (c) { if (c._acctId) (byTk[c._tk || prefTk] = byTk[c._tk || prefTk] || {})[c._acctId] = true; });
  for (var tk in byTk) {
    var ids = Object.keys(byTk[tk]);
    for (var j = 0; j < ids.length; j += 50) {
      var chunk = ids.slice(j, j + 50);
      var bb = chunk.map(function (id) { return { method: 'GET', relative_url: id + '/insights?fields=spend&date_preset=last_7d' }; });
      try {
        var body = new URLSearchParams(); body.append('batch', JSON.stringify(bb)); body.append('access_token', tk);
        var resp = await fetch(API + '/', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() });
        var arr = await resp.json();
        if (Array.isArray(arr)) arr.forEach(function (item, idx) {
          try { var b = JSON.parse(item.body); var sp = (b.data && b.data[0] && parseFloat(b.data[0].spend)) || 0; if (sp > 0) active[chunk[idx]] = true; } catch (e) {}
        });
      } catch (e) {}
    }
  }
  return active;
}

/* AGENDA DE ORCAMENTO (dayparting): nos horarios BR de RULES.budgetSchedule reseta campanha CBO ativa, SO em
   CONTA ATIVA (account_status=1) que teve GASTO nos ultimos 7 dias e com "CBO" no nome (as outras nao mexe).
   CBO diario -> daily_budget. CBO total -> TERMINO p/ o diario desejado (via applyChange, mexe nos conjuntos).
   Slot pode ter `tgt` fixo (03:00/10:30) ou `tiers` por VENDAS DE ONTEM (23:30). 1x por slot/dia (KV budSched). */
async function runBudgetSchedule(env, camps, dailyCamps, applyMode, tokens, forceSlot) {
  var sched = RULES.budgetSchedule || [];
  var brMin = brHour() * 60 + brMinute();
  var due = null, forced = false;
  if (forceSlot) {
    /* DISPARO MANUAL (/run?sched=HHMM): ignora a janela de horario e o guard do dia -> aplica AGORA p/ testar. */
    for (var fi = 0; fi < sched.length; fi++) { if ((('0' + sched[fi].h).slice(-2) + ('0' + sched[fi].m).slice(-2)) === forceSlot) { due = sched[fi]; forced = true; break; } }
  } else {
    for (var i = 0; i < sched.length; i++) {
      var t = sched[i].h * 60 + sched[i].m;
      if (brMin >= t && brMin < t + (RULES.schedWindowMin || 12)) { due = sched[i]; break; }
    }
  }
  if (!due) return { due: null, applied: [], forced: forced };
  var today = brDatePlus(0);
  var slotKey = ('0' + due.h).slice(-2) + ('0' + due.m).slice(-2);
  var guard = {}; try { var g = await env.RULES_KV.get('budSched'); if (g) { var gj = JSON.parse(g); if (gj && typeof gj === 'object') guard = gj; } } catch (e) {}
  var live = applyMode === 'live';
  var applied = [], dirty = false;
  /* Slot ESCALONADO por vendas de ONTEM (ex.: 23:30) -> busca as vendas de ontem 1x. */
  var yMap = due.tiers ? await fetchYesterdaySales(env) : null;
  var all = (camps || []).concat(dailyCamps || []);
  for (var j = 0; j < all.length; j++) {
    var c = all[j];
    if ((c.effective_status || c.status || '').toUpperCase() !== 'ACTIVE') continue;
    /* RESET SO MEXE EM: campanha com "CBO" no nome + conta ATIVA (status 1) com atividade nos ult. 7 dias.
       O resto (sem "CBO", ou conta parada/bloqueada/sem gasto 7d) fica QUIETO — nao reseta. */
    if ((c.name || '').toUpperCase().indexOf('CBO') < 0) continue;
    if (!ACCT_ACTIVE_7D[c._acctId]) continue;
    var gk = c.id + ':' + slotKey + ':' + today;
    if (!forced && guard[gk]) continue; /* ja aplicou este slot hoje (disparo manual ignora o guard) */
    if (due.skipIfSales && (c._sales || 0) > 0) continue; /* 10:30: NAO reseta campanha que ja vendeu hoje (venda = RedTrack) */
    var isDaily = !c.lifetime_budget && !!c.daily_budget;
    /* alvos deste slot p/ esta campanha: fixo (tgt) OU faixa por vendas de ontem (tiers, ordenadas por min desc). */
    var dailyTgt, totalTgt, totalMaxHere = false, ySales = 0;
    if (due.tiers) {
      ySales = (yMap && yMap[String(c.id)]) || 0;
      var tier = null;
      for (var ti = 0; ti < due.tiers.length; ti++) { if (ySales >= due.tiers[ti].min) { tier = due.tiers[ti]; break; } }
      if (!tier) tier = due.tiers[due.tiers.length - 1];
      dailyTgt = tier.daily; totalTgt = tier.total;
    } else {
      dailyTgt = due.tgt; totalTgt = due.tgt; totalMaxHere = !!due.totalMax;
    }
    var okApplied = false, note = due.tiers ? (' [' + ySales + ' venda(s) ontem]') : '';
    var shownTgt = isDaily ? dailyTgt : totalTgt;
    if (live) {
      try {
        if (isDaily) {
          await withTokenFallback(tokens, c._tk, function (tk) { return postForm(c.id, tk, { daily_budget: Math.round(dailyTgt * 100) }); });
          okApplied = true;
        } else if (c.lifetime_budget) {
          var rem = remainingOf(c);
          if (rem > 0) {
            /* totalMax (ex.: slot 03:00): CBO total vai p/ +cutDaysMax(364)d direto (nao calcula do tgt). */
            var days = totalMaxHere ? (RULES.cutDaysMax || 364) : Math.min(RULES.cutDaysMax || 364, Math.max(1, Math.ceil(rem / totalTgt)));
            if (!totalMaxHere && days >= (RULES.cutDaysMax || 364)) note += ' (min ~$' + Math.round(rem / (RULES.cutDaysMax || 364)) + '/dia — teto de 1 ano)';
            if (totalMaxHere) note += ' (+' + days + 'd)';
            await applyChange(c, tokens, brDatePlus(days));
            okApplied = true;
          } else { note += ' (sem saldo)'; }
        }
      } catch (e) { note += ' (ERRO: ' + (e && e.message ? String(e.message).slice(0, 90) : String(e)) + ')'; }
    }
    /* SO marca "feito do dia" se aplicou DE VERDADE (live + okApplied). BUG CORRIGIDO 01/08: antes marcava o
       guard p/ QUALQUER campanha processada — inclusive quando o POST FALHAVA (ex.: token morto) ou em DRY —
       entao o slot era "consumido" sem aplicar e NUNCA reaplicava no dia (= "nao aplicou dia nenhum"). Agora:
       falha/dry NAO consome o slot -> retenta nos proximos ciclos da janela e o erro aparece no Telegram. */
    if (okApplied) { guard[gk] = today; dirty = true; }
    applied.push({ id: c.id, name: c.name, tipo: isDaily ? 'diario' : 'total', tgt: shownTgt, ok: okApplied, note: note });
  }
  if (dirty) {
    var clean = {}; Object.keys(guard).forEach(function (k) { if (guard[k] === today) clean[k] = today; });
    try { await env.RULES_KV.put('budSched', JSON.stringify(clean)); } catch (e) {}
  }
  return { due: due, slotKey: slotKey, applied: applied, forced: forced };
}

/* Reduz um texto (motivo da Meta, que costuma ser um parágrafo) a UMA frase curta p/ o Telegram:
   colapsa espaços, pega a 1a frase (até . ! ?) e corta em ~140 chars. */
function firstSentence(txt) {
  if (!txt) return '';
  var s = String(txt).replace(/\s+/g, ' ').trim();
  var m = s.match(/^(.*?[.!?])(\s|$)/);
  if (m && m[1]) s = m[1];
  if (s.length > 140) s = s.slice(0, 137).replace(/\s+\S*$/, '') + '…';
  return s.trim();
}
/* Extrai o MOTIVO da rejeição de um anúncio. A rejeição por POLÍTICA (ex.: uso de figura pública)
   NÃO vem em issues_info — vem em ad_review_feedback.global/placement_specific (o mesmo texto que
   aparece no Gerenciador). Ordem: issues_info.error_summary (curto) -> mensagem do ad_review_feedback
   -> error_message. Sempre reduzido a 1 frase curta. */
function adRejectReason(ad) {
  var reason = '';
  if (Array.isArray(ad.issues_info) && ad.issues_info.length) {
    var ii = ad.issues_info[0];
    reason = ii.error_summary || '';
    if (!reason) reason = ii.error_message || '';
  }
  if (!reason && ad.ad_review_feedback && typeof ad.ad_review_feedback === 'object') {
    var fb = ad.ad_review_feedback;
    /* global = { <categoria ou id>: "mensagem" } */
    var g = fb.global;
    if (g && typeof g === 'object') {
      var gk = Object.keys(g);
      if (gk.length) reason = (typeof g[gk[0]] === 'string' && g[gk[0]]) ? g[gk[0]] : gk[0];
    }
    /* placement_specific = { <placement>: { <categoria>: "mensagem" } } */
    if (!reason && fb.placement_specific && typeof fb.placement_specific === 'object') {
      var ps = fb.placement_specific, pk = Object.keys(ps);
      for (var pi = 0; pi < pk.length && !reason; pi++) {
        var inner = ps[pk[pi]];
        if (inner && typeof inner === 'object') {
          var ik = Object.keys(inner);
          if (ik.length) reason = (typeof inner[ik[0]] === 'string' && inner[ik[0]]) ? inner[ik[0]] : ik[0];
        }
      }
    }
  }
  if (!reason && Array.isArray(ad.issues_info) && ad.issues_info.length) reason = ad.issues_info[0].error_message || '';
  return firstSentence(reason);
}
/* ── ANÚNCIOS REJEITADOS/DESATIVADOS pela Meta: varre os anúncios das campanhas coletadas (as mesmas
   que aparecem no dash) e devolve os que estão DISAPPROVED (rejeitado) ou WITH_ISSUES, com o MOTIVO
   (issues_info + ad_review_feedback), nome da CAMPANHA e nome do ANÚNCIO. Filtra por effective_status
   na própria edge /ads (só puxa os rejeitados = leve) e roda em LOTE por token (50 campanhas/chamada,
   Batch API) p/ não estourar rate limit. */
async function checkAdRejections(env, allCamps) {
  var out = [], actives = [];
  var byTk = {};
  allCamps.forEach(function (c) { if (c && c.id && c._tk) (byTk[c._tk] = byTk[c._tk] || []).push(c); });
  /* Puxa ATIVO + todos os status-PROBLEMA do Facebook (rejeitado, com problema/atualização necessária, em
     análise, em processamento, pendência de pagamento). O ATIVO entra só p/ RESETAR o episódio quando o anúncio
     volta a rodar (aí, se quebrar de novo, re-notifica). Escopo = por CAMPANHA (leve). */
  var rel = 'ads?fields=name,effective_status,issues_info,ad_review_feedback&effective_status=' + encodeURIComponent('["ACTIVE","DISAPPROVED","WITH_ISSUES","PENDING_REVIEW","IN_PROCESS","PENDING_BILLING_INFO"]') + '&limit=100';
  /* NÃO é problema: ativo, pausado (qualquer forma), arquivado/excluído, pré-aprovado. Qualquer outro = PROBLEMA. */
  var NOTPROB = { 'ACTIVE': 1, 'PAUSED': 1, 'ADSET_PAUSED': 1, 'CAMPAIGN_PAUSED': 1, 'ARCHIVED': 1, 'DELETED': 1, 'PREAPPROVED': 1 };
  for (var tk in byTk) {
    var list = byTk[tk];
    for (var i = 0; i < list.length; i += 50) {
      var chunk = list.slice(i, i + 50);
      var batch = chunk.map(function (c) { return { method: 'GET', relative_url: c.id + '/' + rel }; });
      try {
        var body = new URLSearchParams(); body.append('batch', JSON.stringify(batch)); body.append('access_token', tk);
        var resp = await fetch(API + '/', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() });
        var arr = await resp.json();
        if (Array.isArray(arr)) arr.forEach(function (item, idx) {
          var camp = chunk[idx], ads = [];
          try { var b = JSON.parse(item.body); ads = b.data || []; } catch (e) {}
          ads.forEach(function (ad) {
            var st = (ad.effective_status || '').toUpperCase();
            if (st === 'ACTIVE') { actives.push(ad.id); return; } /* ativo -> reseta episódio */
            if (NOTPROB[st]) return;                               /* pausado/arquivado -> ignora */
            out.push({ campId: camp.id, campName: camp.name || camp.id, adId: ad.id, adName: ad.name || ad.id, status: st, reason: adRejectReason(ad) });
          });
        });
      } catch (e) {}
    }
  }
  return { problems: out, actives: actives };
}

/* ---------- execução principal ---------- */
/* Le o MINIMO que a Meta exige quando recusa um spend_cap baixo ("must be at least X" / "pelo menos X"). */
function metaMinCentsW(msg) {
  msg = String(msg || '');
  var m = msg.match(/pelo menos[^\d]*([\d.,]+)/i) || msg.match(/at least[^\d]*([\d.,]+)/i) || msg.match(/[R$U]?\$\s*([\d.,]+)/);
  if (!m) return 0;
  var num = m[1];
  if (num.indexOf(',') >= 0) num = num.replace(/\./g, '').replace(',', '.');
  var v = parseFloat(num);
  if (!isFinite(v) || v <= 0) return 0;
  return Math.ceil(v * 100 * 1.03) + 100;
}
/* Aplica spend_cap na CAMPANHA; se a Meta recusar por MINIMO, le o minimo e reaplica (ate 4x). */
async function applyCampCapW(tk, campId, cents) {
  var v = cents;
  for (var n = 0; n < 4; n++) {
    try { await postForm(campId, tk, { spend_cap: v }); return v; }
    catch (e) { var mn = metaMinCentsW(e && e.message); if (mn && mn > v) { v = mn; continue; } throw e; }
  }
  return v;
}
/* VITALICIO: baixa o lifetime_budget da CAMPANHA p/ o teto (a campanha para ao atingir). Min-retry. */
async function applyLifeBudgetW(tk, campId, cents) {
  var v = cents;
  for (var n = 0; n < 4; n++) {
    try { await postForm(campId, tk, { lifetime_budget: v }); return v; }
    catch (e) { var mn = metaMinCentsW(e && e.message); if (mn && mn > v) { v = mn; continue; } throw e; }
  }
  return v;
}
/* POST em LOTE (Batch API) — sub-requests ja prontos (relative_url + body). Lotes de 50. */
async function batchPostW(tk, batchArr) {
  for (var i = 0; i < batchArr.length; i += 50) {
    var chunk = batchArr.slice(i, i + 50);
    var body = new URLSearchParams(); body.append('batch', JSON.stringify(chunk)); body.append('access_token', tk);
    try { await fetch(API + '/', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() }); } catch (e) {}
  }
}
/* ── LIMITE DE MADRUGADA (dayparting de GASTO, automatico) — SO LIMITA, NAO REMOVE ──
   O robo SO APLICA o teto. NAO remove de manha — o usuario remove MANUAL no dash.
   Janela BR: R_MADSTART..R_MADEND em "HH:MM" (default 23:30 -> 07:00, ATRAVESSA a meia-noite). Comeca 23:30,
   segue rodando a cada ciclo ate 07:00 pegando campanhas que ainda nao limitaram (ex.: pausada 23:30 reativada
   00:05). Seta spend_cap NA CAMPANHA = gasto_TOTAL_da_campanha + v -> gasta no maximo $v na madrugada e para.
   Guard por SESSAO (madCapDay=sessao; a sessao e a MESMA de 23:30 ate 07:00 do dia seguinte) -> aplica 1x por
   madrugada, sem reaplicar apos a meia-noite. So em applyMode 'live'. Vale p/ CBO total E diario. Se a Meta
   recusar por minimo, applyCampCapW sobe p/ o minimo. Config: madGlobal {v,en} (todas) + madrugada {campId:{v,en}}
   (en:false EXCLUI; v>0 valor proprio). Vem do dashboard via POST /madrugada. */
async function runMadrugada(env, allCamps, applyMode, force, tokens) {
  /* GLOBAL (KV madGlobal {v,en}) = vale p/ TODAS as campanhas ativas. OVERRIDES (KV madrugada {campId:{v,en}}):
     en:false EXCLUI a campanha; v>0 usa esse valor no lugar do global. */
  var glob = {}; try { var gs = await env.RULES_KV.get('madGlobal'); if (gs) glob = JSON.parse(gs) || {}; } catch (e) {}
  var over = {}; try { var os = await env.RULES_KV.get('madrugada'); if (os) over = JSON.parse(os) || {}; } catch (e) {}
  var globalOn = !!(glob && glob.en && parseFloat(glob.v) > 0), globalV = parseFloat(glob.v) || 0;
  /* JANELA em MINUTOS do dia (BR). Suporta CRUZAR A MEIA-NOITE (ex.: 23:30 -> 07:00). Config via env
     R_MADSTART/R_MADEND em "HH:MM" (ou hora inteira). Default: 23:30 -> 07:00. */
  var parseHM = function (str, defMin) { if (str == null || str === '') return defMin; var m = String(str).match(/(\d+)\s*[:h.]?\s*(\d*)/); if (!m) return defMin; var hh = parseInt(m[1]) || 0, mm = parseInt(m[2]) || 0; return hh * 60 + mm; };
  var startMin = parseHM(env.R_MADSTART, 23 * 60 + 30); /* 23:30 */
  var endMin = parseHM(env.R_MADEND, 7 * 60);           /* 07:00 */
  var nowMin = brHour() * 60 + brMinute();
  var crosses = startMin > endMin; /* janela atravessa a meia-noite */
  var inWindow = force || (crosses ? (nowMin >= startMin || nowMin < endMin) : (nowMin >= startMin && nowMin < endMin));
  if (!inWindow) return { configured: 0, global: globalOn ? globalV : 0, brNow: nowMin, window: [startMin, endMin], note: 'fora da janela' };
  /* SESSÃO da madrugada (chave do guard): a MESMA p/ 23:30 de hoje e 00:05 de amanhã, p/ não reaplicar após
     a meia-noite. Antes da meia-noite (nowMin>=start) = hoje; de madrugada (nowMin<end) = ontem. force=hoje. */
  var session = (force || nowMin >= startMin) ? brDatePlus(0) : brDatePlus(-1);
  var today = brDatePlus(0);
  var isActive = function (c) { return (c.effective_status || c.status || '').toUpperCase() === 'ACTIVE'; };
  /* Lista de alvos = campanhas ATIVAS com valor efetivo (override ou global). */
  var targetsList = [];
  (allCamps || []).forEach(function (c) {
    if (!c || !c._tk || !isActive(c)) return;
    var ov = over[c.id], v = 0;
    if (ov) { if (ov.en === false) return; v = parseFloat(ov.v) || 0; }
    if (!(v > 0) && globalOn) v = globalV;
    if (v > 0) targetsList.push({ c: c, v: v });
  });
  if (!targetsList.length) return { configured: 0, global: globalOn ? globalV : 0 };
  /* originais dos orcamentos VITALICIOS baixados (p/ o dash restaurar de manha). {campId: origCents} */
  var origBud = {}; try { var ob = await env.RULES_KV.get('madOrigBud'); if (ob) origBud = JSON.parse(ob) || {}; } catch (e) {}
  var origDirty = false;
  var capDay = {}; try { var cdv = await env.RULES_KV.get('madCapDay'); if (cdv) capDay = JSON.parse(cdv) || {}; } catch (e) {}
  var capDirty = false, applied = [], errors = [];
  var MAXOPS = 18, ops = 0; /* teto de operacoes por ciclo (subrequests do Cloudflare); o resto continua no proximo ciclo (guard por campanha) */
  /* O robo SO LIMITA (aplica o teto 1x na 1a rodada da janela). NAO REMOVE — o usuario remove MANUAL no dash. */
  /* MECANISMO por TIPO DE ORCAMENTO (NUNCA mexe no orcamento da campanha): DIARIO -> spend_cap da campanha
     (gasto+X). VITALICIO -> LIMITE DE GASTO nos conjuntos ativos (lifetime_spend_cap), distribuindo o X: a
     soma dos tetos = gasto+X, entao a campanha para em ~gasto+X sem tocar no orcamento total. Dash remove de manha. */
  for (var i = 0; i < targetsList.length; i++) {
    if (ops >= MAXOPS) break;
    var camp = targetsList[i].c, id = camp.id, X = targetsList[i].v, tk = camp._tk;
    if (capDay[id] === session) continue; /* ja limitou nesta madrugada (23:30 -> 07:00) */
    ops++;
    var isLife = parseInt(camp.lifetime_budget) > 0;
    var cd = null; try { cd = await fj(API + '/' + id + '?fields=insights.date_preset(maximum){spend}&access_token=' + tk); } catch (e) {}
    var campSpend = (cd && cd.insights && cd.insights.data && cd.insights.data[0]) ? (parseFloat(cd.insights.data[0].spend) || 0) : 0;
    var capCents = Math.max(1, Math.round((campSpend + X) * 100));
    if (applyMode === 'live') {
      try {
        if (isLife) {
          /* garante os conjuntos carregados; aplica o limite de gasto do conjunto (NAO mexe no orcamento). */
          if (!camp._adsets || !camp._adsets.length) { try { await batchAdsetCaps([camp]); } catch (e) {} }
          var okLife = await applySpendCap(camp, tokens, campSpend, campSpend + X);
          if (!okLife) throw new Error('limite nao aplicado nos conjuntos (sem conjunto ativo ou Meta recusou)');
        } else {
          await applyCampCapW(tk, id, capCents);
        }
        capDay[id] = session; capDirty = true; applied.push({ id: id, name: camp.name, v: X, life: isLife });
      }
      catch (e) { errors.push({ id: id, name: camp.name, msg: (e && e.message) ? e.message : String(e) }); }
    } else {
      applied.push({ id: id, name: camp.name, v: X, life: isLife }); /* dry: conta como "aplicaria" */
    }
  }
  if (origDirty) { try { await env.RULES_KV.put('madOrigBud', JSON.stringify(origBud)); } catch (e) {} }
  if (capDirty) {
    /* poda sessoes antigas (> 3 dias) p/ nao crescer sem fim */
    var cutS = brDatePlus(-3);
    var clean = {}; Object.keys(capDay).forEach(function (k) { if (capDay[k] >= cutS) clean[k] = capDay[k]; });
    try { await env.RULES_KV.put('madCapDay', JSON.stringify(clean)); } catch (e) {}
  }
  /* AVISO Telegram — 1 FRASE CURTA, 1x por SESSÃO de madrugada. SUCESSO e ERRO têm guards separados. Só em live. */
  var notified = false;
  if (applyMode === 'live' && env.TG_TOKEN && env.TG_CHAT) {
    /* SUCESSO: "deu certo às 23:30". */
    if (applied.length) {
      var okDay = null; try { okDay = await env.RULES_KV.get('madNotifyDay'); } catch (e) {}
      if (okDay !== session) {
        var vTxt = globalOn ? ('$' + Math.round(globalV)) : 'o valor';
        try { await sendTelegram(env, '\u{2705} Limite de madrugada 23:30 aplicado em ' + applied.length + ' campanha(s) (gasto atual + ' + vTxt + ').'); notified = true; } catch (e) {}
        try { await env.RULES_KV.put('madNotifyDay', session); } catch (e) {}
      }
    }
    /* ERRO: qual + como arrumar, em 1 frase. */
    if (errors.length) {
      var errDay = null; try { errDay = await env.RULES_KV.get('madErrDay'); } catch (e) {}
      if (errDay !== session) {
        var em = String(errors[0].msg || '').slice(0, 140);
        var dica = /at least|pelo menos|too low|mínimo|minimo/i.test(em) ? ' (aumente o valor no dash)' : (/token|OAuth|190|session/i.test(em) ? ' (token inválido — gere um novo)' : ' (veja o valor/campo no dash)');
        try { await sendTelegram(env, '\u{26A0}\u{FE0F} Madrugada 23:30 — erro em ' + errors.length + ' campanha(s): ' + em + '.' + dica); } catch (e) {}
        try { await env.RULES_KV.put('madErrDay', session); } catch (e) {}
      }
    }
  }
  return { configured: targetsList.length, skippedLifetime: skippedLife, global: globalOn ? globalV : 0, applied: applied.length, errors: errors.length, err1: errors.length ? errors[0].msg : null, notified: notified, session: session, brNow: nowMin, window: [startMin, endMin], mode: applyMode };
}
async function run(env, opts) {
  var forceSched = (opts && opts.forceSched) || null; /* /run?sched=HHMM: dispara o reset daquele slot AGORA (teste) */
  RULES = buildRules(env); // aplica os parametros das variaveis do Cloudflare (ou os padroes)
  // chave-mestra liga/desliga (KV). Default ligado.
  var enabled = true;
  try { var s = await env.RULES_KV.get('enabled'); if (s === 'off') enabled = false; } catch (e) {}
  if (!enabled) return { skipped: 'desligado pela chave-mestra (KV enabled=off)' };

  /* APPLY_MODE efetivo: a chave KV `applyMode` (controlada pelo interruptor do dashboard) VENCE o env/wrangler.
     Assim o modo sobrevive a deploy (o toml nao reverte mais) e o usuario liga/desliga o "live" pela tela. */
  var applyMode = env.APPLY_MODE === 'live' ? 'live' : 'dry';
  try { var am2 = await env.RULES_KV.get('applyMode'); if (am2 === 'live' || am2 === 'dry') applyMode = am2; } catch (e) {}
  /* 🕛 AUTO-LIGAR o interruptor à MEIA-NOITE BRT (pedido 20/11): na 1a rodada da hora 0 (00h–00h59 São Paulo,
     GMT-3) de cada dia, liga o robô (applyMode=live no KV). Dedup por dia (KV `autoLiveDay`): se o Emerson
     DESLIGAR depois, NÃO re-liga até a próxima meia-noite. Env `R_AUTOLIVE='off'` desativa este automatismo. */
  var _autoLive = null;
  try {
    if ((env.R_AUTOLIVE || 'off') !== 'off' && new Date(Date.now() - 3 * 3600000).getUTCHours() === 0) { /* 02/12: default OFF — não acende sozinho à meia-noite. Reativar: env R_AUTOLIVE='on'. */
      var _alToday = brDatePlus(0);
      var _alPrev = null; try { _alPrev = await env.RULES_KV.get('autoLiveDay'); } catch (e) {}
      if (_alPrev !== _alToday) {
        try { await env.RULES_KV.put('autoLiveDay', _alToday); } catch (e) {}
        try { await env.RULES_KV.put('applyMode', 'live'); applyMode = 'live'; } catch (e) {}
        _autoLive = { ligou: true, dia: _alToday };
        if (env.TG_TOKEN) { try { await sendTelegram(env, '🟢 Robô LIGADO automaticamente (meia-noite BRT) — regras em modo LIVE.'); } catch (e) {} }
      }
    }
  } catch (e) {}

  var tokens = JSON.parse(env.META_TOKENS || '[]');
  var camps = await collect(env);
  var moodObj = computeMood(camps);
  /* AGENDA DE ORCAMENTO (dayparting) — reseta o orcamento nos horarios fixos (23:30/03:00/11:00 BR). */
  /* RESETS DE ORCAMENTO (dayparting 23:30/03:00/10:30) REMOVIDOS (01/08) — o usuario ajusta o orcamento
     MANUALMENTE pelo dashboard. O robo NAO mexe mais em orcamento por horario. */
  var schedRes = null;
  DIAG.sched = 'resets de orcamento REMOVIDOS (ajuste manual pelo dashboard)';
  if (_autoLive) DIAG.autoLive = _autoLive;
  /* Mapa da ULTIMA regra aplicada por campanha (compartilhado c/ o dashboard). Usado p/ NAO
     reaplicar a MESMA regra consecutivamente (ex: LIMITAR nao repete enquanto a campanha fica
     na faixa). Se ela MUDAR de regra (ex: vira ESCALAR) e DEPOIS voltar pra LIMITAR, reaplica,
     porque a ultima aplicada passou a ser ESCALAR. Reseta no dia seguinte. */
  var appliedMap = {}; try { var am = await env.RULES_KV.get('applied'); if (am) appliedMap = JSON.parse(am); } catch (e) {}
  /* Historico append-only do robo (lista RICA, cap 500). So cresce quando aplica de verdade (live). */
  var histLog = []; try { var hl = await env.RULES_KV.get('histLog'); if (hl) { var ph = JSON.parse(hl); if (Array.isArray(ph)) histLog = ph; } } catch (e) {}
  var histDirty = false;
  /* Ultimo AUMENTO por campanha (do historico) — p/ a regra: campea so recebe AUMENTAR se nao aumentou
     nos ult. aumCampeaDays dias. Aumento = sig AUMENTAR ou entrada com dailyNew > dailyOld. */
  var lastIncByCamp = {};
  histLog.forEach(function (e) {
    if (!e || !e.day) return;
    var isInc = e.sig === 'AUMENTAR' || (typeof e.dailyNew === 'number' && typeof e.dailyOld === 'number' && e.dailyNew > e.dailyOld);
    if (!isInc) return;
    var id = String(e.id);
    if (!lastIncByCamp[id] || e.day > lastIncByCamp[id]) lastIncByCamp[id] = e.day;
  });
  camps.forEach(function (c) { c._lastIncDay = lastIncByCamp[String(c.id)] || null; });
  /* ESTADO DE CORTE por campanha: olha a ULTIMA entrada do historico que mudou o TERMINO (endNew).
     Se essa ultima mudanca foi um CORTAR, guarda o diario ANTERIOR (dailyOld) — e o valor que a regra
     RESTAURAR devolve quando o ROAS recupera. histLog e mais-novo-primeiro, entao so a 1a de cada id conta. */
  var cutPrevByCamp = {}, seenEndChange = {};
  histLog.forEach(function (e) {
    if (!e || !e.endNew) return;
    var id = String(e.id);
    if (seenEndChange[id]) return;
    seenEndChange[id] = true;
    if (e.sig === 'CORTAR' && typeof e.dailyOld === 'number' && e.dailyOld > 0) cutPrevByCamp[id] = e.dailyOld;
  });
  camps.forEach(function (c) { c._cutPrevDaily = cutPrevByCamp[String(c.id)] || 0; });
  var appliedDirty = false, today = brDatePlus(0);
  /* VIRADA DO DIA: no 1o ciclo de um DIA NOVO, remove o limite de gasto de TODAS as limitadas p/ rodarem
     de novo (ciclo diario). 1x por dia (KV capResetDay). Depois seguem as regras normais neste mesmo ciclo. */
  var capReset = null; try { capReset = await env.RULES_KV.get('capResetDay'); } catch (e) {}
  if (capReset !== today) {
    var toClear = camps.filter(function (c) { return c._hasCap; });
    DIAG.capReset = { day: today, limitadas: toClear.length, mode: applyMode, disabled: true };
    /* DESLIGADO (regras antigas só alertam; e o cap da MADRUGADA você remove MANUAL — o robô não pode remover). */
  }
  var actions = [];
  var pausedList = []; /* campanhas pausadas neste ciclo (p/ alerta Telegram) */
  var limitedList = []; /* campanhas que receberam LIMITE DE GASTO neste ciclo (p/ alerta Telegram) */
  var reactList = [];  /* pausadas ha ~pauseAlertMin min (ROAS>1,3) -> aviso Telegram p/ reativar antes de 1h */
  var unlimitedList = []; /* limite REMOVIDO pelo robo (recuperou ROAS>1,5 na janela) -> aviso Telegram */
  var cortadaList = []; /* campanhas com RITMO REDUZIDO (termino +cutDays) neste ciclo -> aviso Telegram */
  var restList = [];    /* campanhas que RECUPERARAM e tiveram o diario de antes do CORTAR devolvido -> Telegram */
  var valdList = [];    /* CP_VALD (gestao manual): fora das regras -> so DIGEST 1x/dia no Telegram (nenhuma acao) */
  /* Momento em que o robo pausou cada campanha (KV) -> base do aviso "reative antes de 1h". */
  var pausedAt = {}; try { var pa = await env.RULES_KV.get('pausedAt'); if (pa) { var pj = JSON.parse(pa); if (pj && typeof pj === 'object') pausedAt = pj; } } catch (e) {}
  var pausedAtDirty = false;
  for (var i = 0; i < camps.length; i++) {
    var c = camps[i];
    var r = suggestRule(c, moodObj.mood);
    actions.push({ name: c.name, id: c.id, action: r.action, target: r.target, newEnd: r.newEnd, sales: r.sales, spend: Math.round(r.spend), cpa: isFinite(r.cpa) ? Math.round(r.cpa) : null, roas: +r.roas.toFixed(2) });
    /* JA APLICADA HOJE? Olha o mapa COMPARTILHADO `applied` — que recebe tanto as aplicacoes do robo
       quanto as MANUAIS do dashboard (POST /applied). Se a regra ja foi aplicada, NAO avisa de novo:
       o alerta e so p/ regra PENDENTE. (A condicao de CORTAR — 0 venda + gasto — continua verdadeira
       depois de aplicar, entao sem esta guarda o Telegram repetia a cada ciclo, p/ sempre.) */
    var _prevAp = appliedMap[c.id];
    var _jaAplicada = !!(_prevAp && _prevAp.day === today && _prevAp.sig === r.key);

    /* CP_VALD: robo NAO aplica nada — so junta p/ o DIGEST 1x/dia (so as ATIVAS). */
    if (r.key === 'VALD') { if ((c.effective_status || c.status || '').toUpperCase() === 'ACTIVE') valdList.push({ id: c.id, name: c.name, spend: Math.round(r.spend), sales: r.sales, roas: +r.roas.toFixed(2) }); continue; }

    /* REGRAS ANTIGAS = SÓ ALERTA (robô NUNCA aplica sozinho). CORTAR e RESTAURAR viram só aviso no Telegram. */
    if (r.key === 'CORTAR' && !_jaAplicada) cortadaList.push({ id: c.id, name: c.name, action: r.action });
    if (r.key === 'RESTAURAR' && !_jaAplicada) restList.push({ id: c.id, name: c.name, action: r.action });

    /* ── PAUSAR: o robo NAO pausa mais (01/08 — usuario pausa manualmente pelo dashboard). SO avisa no Telegram
       (pausedList) que a campanha entrou na faixa de PAUSAR; nenhuma acao e aplicada. ── */
    if (r.key === 'PAUSAR') {
      if (!_jaAplicada) pausedList.push({ id: c.id, name: c.name, action: r.action });
    } else if (r.key === 'REMLIMITE_AUTO') {
      /* ── RECUPEROU (ROAS>remLimRoas, janela remLimStart..remLimEnd): robo REMOVE o limite sozinho. ── */
      if (!_jaAplicada) unlimitedList.push({ id: c.id, name: c.name, roas: +r.roas.toFixed(2) });
      if (false && (c.effective_status || c.status || '').toUpperCase() === 'ACTIVE') { /* REGRA ANTIGA: só alerta, nunca aplica */
        try {
          await removeCapsForNewDay([c]); /* seta cap = orcamento da campanha (= sem limite) e marca _hasCap=false */
          appliedMap[c.id] = { sig: 'REMLIMITE_AUTO', action: r.action, t: Date.now(), day: today };
          appliedDirty = true;
          histLog.unshift({ id: c.id, name: c.name, t: Date.now(), day: today, sig: 'REMLIMITE_AUTO', action: r.action, roas: +r.roas.toFixed(2), sales: r.sales, spend: Math.round(r.spend), dailyNew: null, endNew: null, source: 'robo', tkId: (c._tk ? String(c._tk).slice(-6) : '') });
          if (histLog.length > 500) histLog = histLog.slice(0, 500);
          histDirty = true;
        } catch (e) {}
      }
    } else if (r.key === 'LIMITAR_GASTO') {
      /* ── LIMITAR GASTO (soft-stop): aplica lifetime_spend_cap nos conjuntos (live, campanha ativa,
         respeitando cooldown). NAO pausa. REMLIMITE fica de fora (remocao SO manual / virada). ── */
      limitedList.push({ id: c.id, name: c.name, action: r.action });
      if (false && (c.effective_status || c.status || '').toUpperCase() === 'ACTIVE') { /* REGRA ANTIGA: só alerta, nunca aplica */
        var prevL = appliedMap[c.id];
        var sameL = prevL && prevL.day === today && prevL.sig === r.key; /* nao repete a MESMA acao no mesmo dia */
        var ckL = 'cd:' + c.id, lastL = 0;
        try { lastL = parseInt(await env.RULES_KV.get(ckL)) || 0; } catch (e) {}
        if (!sameL && (Date.now() - lastL >= RULES.cooldownMin * 60 * 1000)) {
          /* target = teto alvo: sem venda -> limSpendCap($100); ROAS<=1,4/CPC -> gasto de hoje. */
          var okL = await applySpendCap(c, tokens, r.spend, (typeof r.target === 'number' && r.target > 0) ? r.target : RULES.limSpendCap);
          if (okL) {
            try { await env.RULES_KV.put(ckL, String(Date.now())); } catch (e) {}
            appliedMap[c.id] = { sig: r.key, action: r.action, t: Date.now(), day: today };
            appliedDirty = true;
            histLog.unshift({ id: c.id, name: c.name, t: Date.now(), day: today, sig: r.key, action: r.action, roas: +r.roas.toFixed(2), sales: r.sales, spend: Math.round(r.spend), dailyOld: null, dailyNew: null, endOld: null, endNew: null, source: 'robo', tkId: (c._tk ? String(c._tk).slice(-6) : '') });
            if (histLog.length > 500) histLog = histLog.slice(0, 500);
            histDirty = true;
          }
        }
      }
    } else if (false && r.newEnd && r.key && r.key !== 'AUMENTAR') { /* REGRA ANTIGA (CORTAR/RESTAURAR): só alerta, NUNCA aplica */
      /* AUMENTAR fica de FORA do auto-apply (usuario faz manual pelo dashboard). O robo so sugere. */
      var prev = appliedMap[c.id];
      var sameAsLast = prev && prev.day === today && prev.sig === r.key; // a ULTIMA aplicada hoje ja foi essa mesma regra -> nao repete (mas reaplica se mudou e voltou)
      var ck = 'cd:' + c.id, last = 0;
      try { last = parseInt(await env.RULES_KV.get(ck)) || 0; } catch (e) {}
      if (!sameAsLast && (Date.now() - last >= RULES.cooldownMin * 60 * 1000)) {
        await applyChange(c, tokens, r.newEnd);
        try { await env.RULES_KV.put(ck, String(Date.now())); } catch (e) {}
        appliedMap[c.id] = { sig: r.key, action: r.action, t: Date.now(), day: today };
        appliedDirty = true;
        /* ANTES da mudanca: ritmo diario atual e termino atual, p/ o dashboard mostrar "anterior -> novo". */
        var dOld = currentDailyOf(c);
        var eOld = null;
        try { if (c.stop_time) { var _so = (typeof c.stop_time === 'number') ? new Date(c.stop_time * 1000) : new Date(c.stop_time); eOld = _so.toISOString().split('T')[0]; } } catch (e) {}
        /* Append RICO no historico do robo (cap 500, mais novo no topo). */
        histLog.unshift({
          id: c.id, name: c.name, t: Date.now(), day: today,
          sig: r.key, action: r.action,
          roas: +r.roas.toFixed(2), sales: r.sales, spend: Math.round(r.spend),
          dailyOld: dOld > 0 ? Math.round(dOld) : null, dailyNew: r.target != null ? Math.round(r.target) : null,
          endOld: eOld, endNew: r.newEnd,
          source: 'robo',
          tkId: (c._tk ? String(c._tk).slice(-6) : '') /* id CURTO do token p/ filtro por estrutura no dashboard */
        });
        if (histLog.length > 500) histLog = histLog.slice(0, 500);
        if (r.key === 'CORTAR') cortadaList.push({ id: c.id, name: c.name, action: r.action });
        if (r.key === 'RESTAURAR') restList.push({ id: c.id, name: c.name, action: r.action });
        histDirty = true;
      }
    }
    /* Rastreio de PAUSA p/ o aviso de reativar ANTES de 1h: campanha ativa -> limpa o registro;
       pausada ha >= pauseAlertMin(50) min (janela de 20 min) e ROAS>minRoas(1,3) -> entra no aviso. */
    var isActiveC = (c.effective_status || c.status || '').toUpperCase() === 'ACTIVE';
    if (isActiveC) { if (pausedAt[c.id]) { delete pausedAt[c.id]; pausedAtDirty = true; } }
    else {
      /* PAUSADA por QUALQUER motivo (robo OU manual): registra quando o robo a viu pausada pela 1a vez. */
      if (!pausedAt[c.id]) { pausedAt[c.id] = Date.now(); pausedAtDirty = true; }
      var elapP = Date.now() - pausedAt[c.id];
      /* AVISO p/ REATIVAR: pausada ha >= pauseAlertMin(30) min E ROAS > reactRoas(1,4). ROAS = RECEITA REAL do
         RedTrack / gasto (o r.roas do suggestRule usa ×260 e dava ROAS FALSO inflado). Fallback vendas×120. */
      var reactRev = c._rev || 0;   /* receita REAL do RedTrack (USD) — sem valor fixo de 120 */
      var reactRoasReal = (c._spendToday > 0 && reactRev > 0) ? (reactRev / c._spendToday) : 0;
      if (reactRev > 0 && elapP >= RULES.pauseAlertMin * 60000 && reactRoasReal > RULES.reactRoas) {
        reactList.push({ id: c.id, name: c.name, mins: Math.round(elapP / 60000), roas: +reactRoasReal.toFixed(2) });
      }
    }
  }
  if (appliedDirty) { try { await env.RULES_KV.put('applied', JSON.stringify(appliedMap)); } catch (e) {} }
  if (histDirty) { try { await env.RULES_KV.put('histLog', JSON.stringify(histLog)); } catch (e) {} }
  if (pausedAtDirty) {
    var cutPa = Date.now() - 26 * 3600000; /* poda so registros MUITO antigos (>26h) — nao zera a pausada ainda ativa */
    var cleanPa = {}; Object.keys(pausedAt).forEach(function (k) { if (pausedAt[k] >= cutPa) cleanPa[k] = pausedAt[k]; });
    try { await env.RULES_KV.put('pausedAt', JSON.stringify(cleanPa)); } catch (e) {}
  }

  /* ── TELEGRAM: avisos das campanhas. Anti-spam por TIMESTAMP: repete o MESMO aviso a cada
     alertRepeatMin(10) min enquanto o estado durar (antes era 1x/dia). ── */
  if (env.TG_TOKEN && env.TG_CHAT) {
    try {
      var repMs = (RULES.alertRepeatMin || 10) * 60000, nowT = Date.now();
      /* tgSent = { chave: timestamp do ultimo envio }. Poda: descarta chaves com > 26h. */
      var sent = {}; try { var ss = await env.RULES_KV.get('tgSent'); if (ss) { var sj = JSON.parse(ss); if (sj && typeof sj === 'object') sent = sj; } } catch (e) {}
      var newSent = {}; Object.keys(sent).forEach(function (k) { if (typeof sent[k] === 'number' && (nowT - sent[k]) < 26 * 3600000) newSent[k] = sent[k]; });
      var canSend = function (k) { return !newSent[k] || (nowT - newSent[k]) >= repMs; };
      /* ACOMPANHAR repete a cada 30 min (pedido do usuário 01/10), independente do alertRepeatMin dos outros. */
      var repMsWatch = 30 * 60000;
      var canSendWatch = function (k) { return !newSent[k] || (nowT - newSent[k]) >= repMsWatch; };
      /* ROAS CRÍTICO repete DE HORA EM HORA (pedido do usuário 02/10). */
      var repMsHour = 60 * 60000;
      var canSendHour = function (k) { return !newSent[k] || (nowT - newSent[k]) >= repMsHour; };
      var liveMode = false; /* REGRAS ANTIGAS = SÓ ALERTA: o robô nunca aplica (só a madrugada aplica). */
      /* AVISO "ROAS baixo — ACOMPANHAR" (24/09): a gente NÃO pausa mais; só avisa p/ acompanhar/limitar. ROAS < 1,5, a cada 30 min. */
      var lines = [];
      for (var pi = 0; pi < pausedList.length; pi++) {
        var pp = pausedList[pi];
        var pk = pp.id + ':watch';
        if (canSendWatch(pk)) { lines.push('• ' + pp.name + '\n   ' + pp.action); newSent[pk] = nowT; }
      }
      if (lines.length) {
        var show = lines.slice(0, 25);
        if (lines.length > 25) show.push('…e mais ' + (lines.length - 25) + ' campanha(s).');
        await sendTelegram(env, '\u{1F440} ROAS baixo — ACOMPANHAR (o robô NÃO pausa; limite no dash se quiser) — ' + lines.length + ' campanha(s):\n\n' + show.join('\n\n'));
      }
      /* 🔴 "ROAS CRÍTICO — VERIFIQUE" REMOVIDO (08/11): agora o robô PAUSA sozinho por ROAS<1,4 (≥1 venda) e
         manda "⏸️ PAUSADO por ROAS baixo" no fim do run(). O aviso de verificar virou redundante. */
      /* 🛑 ÚNICO AVISO ATIVO (pedido 02/12): campanha ATIVA, 0 venda, gasto > $150 (env R_NOSALE_ALERT_SPEND).
         1x por campanha a cada 24h (canSendDay). sendTelegram com force=true p/ furar o silêncio global.
         Exige c._rtOk (RedTrack carregou) senão "0 venda" é falso. TODOS os outros avisos ficam silenciados.
         (Bloco antigo "SEM VENDA — PAUSAR" de 23/11 foi reaproveitado aqui; a régua de pausa segue na roasRule.) */
      var repMsDay = 24 * 3600000;
      var canSendDay = function (k) { return !newSent[k] || (nowT - newSent[k]) >= repMsDay; };
      var _ns150 = parseFloat(env.R_NOSALE_ALERT_SPEND) || 150;
      var linesNS = [];
      (camps.concat(DAILY_CAMPS)).forEach(function (c) {
        if (!c._rtOk) return; /* só campanhas com RedTrack confiável (senão 0-venda é falso) */
        if ((c.effective_status || c.status || '').toUpperCase() !== 'ACTIVE') return;
        if ((c._sales || 0) > 0) return; /* só SEM venda */
        var nsp = c._spendToday || 0; if (nsp <= _ns150) return; /* passou de $150 */
        var nk = c.id + ':ns150';
        if (!canSendDay(nk)) return; /* 1x por dia por campanha */
        linesNS.push('• ' + c.name + '\n   0 venda · gasto $' + Math.round(nsp) + ' (> $' + _ns150 + ')');
        newSent[nk] = nowT;
      });
      if (linesNS.length) {
        var showNS = linesNS.slice(0, 25);
        if (linesNS.length > 25) showNS.push('…e mais ' + (linesNS.length - 25) + ' campanha(s).');
        await sendTelegram(env, '\u{1F6D1} SEM venda e passou de $' + _ns150 + ' — ' + linesNS.length + ' campanha(s):\n\n' + showNS.join('\n\n'), true);
      }
      /* LIMITE DE GASTO (soft-stop sem venda). */
      var linesL = [];
      for (var li = 0; li < limitedList.length; li++) {
        var ll = limitedList[li];
        var lk = ll.id + ':limit';
        if (canSend(lk)) { linesL.push('• ' + ll.name + '\n   ' + ll.action); newSent[lk] = nowT; }
      }
      if (linesL.length) {
        var showL = linesL.slice(0, 25);
        if (linesL.length > 25) showL.push('…e mais ' + (linesL.length - 25) + ' campanha(s).');
        var headL = liveMode ? '\u{1F6A7} Robô LIMITOU o gasto de ' : '⚠️ Robô LIMITARIA o gasto (dry) de ';
        await sendTelegram(env, headL + linesL.length + ' campanha(s):\n\n' + showL.join('\n\n'));
      }
      /* 🚫 AVISO "Robô REDUZIRIA o ritmo (dry, não aplicou)" REMOVIDO (pedido do usuário 29/09): conflitava/
         duplicava com o "ROAS baixo — ACOMPANHAR" (mesma campanha aparecia nos dois). O CORTAR/REDUZIR RITMO
         é alerta-only mesmo, então não manda mais esse bloco. (cortadaList continua populada, só não envia.) */
      /* RESTAURAR: recuperou o ROAS e recebeu de volta o diario de antes do CORTAR. */
      var linesR2 = [];
      for (var r2i = 0; r2i < restList.length; r2i++) {
        var rr2 = restList[r2i];
        var ckR2 = rr2.id + ':restaurar';
        if (canSend(ckR2)) { linesR2.push('• ' + rr2.name + '\n   ' + rr2.action); newSent[ckR2] = nowT; }
      }
      if (linesR2.length) {
        var showR2 = linesR2.slice(0, 25);
        if (linesR2.length > 25) showR2.push('…e mais ' + (linesR2.length - 25) + ' campanha(s).');
        await sendTelegram(env, '\u{21A9}\u{FE0F} RECUPEROU — diário de antes do CORTAR devolvido em ' + linesR2.length + ' campanha(s):\n\n' + showR2.join('\n\n'));
      }
      /* AGENDA DE ORCAMENTO (dayparting): reset por horario. 1x por slot (guard KV), entao nao precisa canSend. */
      if (schedRes && schedRes.due && schedRes.applied && schedRes.applied.length) {
        var linesSch = schedRes.applied.slice(0, 25).map(function (a) {
          return '• ' + a.name + '\n   ' + (a.tipo === 'diario' ? 'orçamento diário' : 'término (diário desejado)') + ' → $' + a.tgt + '/dia' + (a.note || '') + (a.ok ? '' : ' [dry]');
        });
        if (schedRes.applied.length > 25) linesSch.push('…e mais ' + (schedRes.applied.length - 25) + ' campanha(s).');
        var hhmmSch = ('0' + schedRes.due.h).slice(-2) + ':' + ('0' + schedRes.due.m).slice(-2);
        var headSch = liveMode ? '\u{1F504} Reset de orçamento ' : '⚠️ Reset de orçamento (dry) ';
        var sufSch = schedRes.due.tiers ? '(por vendas de ontem)' : ('→ $' + schedRes.due.tgt + '/dia');
        await sendTelegram(env, headSch + hhmmSch + ' BR ' + sufSch + ' em ' + schedRes.applied.length + ' campanha(s):\n\n' + linesSch.join('\n\n'));
      }
      /* CP_VALD (gestao manual): DIGEST 1x/dia. Lista as VALD ATIVAS com gasto/venda/ROAS p/ o Emerson decidir.
         Guard KV `valdDay` = ultimo dia enviado -> 1x por dia (independente de live/dry; e so aviso). */
      if (valdList.length) {
        var valdDay = null; try { valdDay = await env.RULES_KV.get('valdDay'); } catch (e) {}
        if (valdDay !== today) {
          var linesV = valdList.slice(0, 40).map(function (v) {
            return '• ' + v.name + '\n   gasto $' + v.spend + ' · ' + v.sales + ' venda(s) · ROAS ' + v.roas.toFixed(2);
          });
          if (valdList.length > 40) linesV.push('…e mais ' + (valdList.length - 40) + ' campanha(s).');
          await sendTelegram(env, '\u{1F4CB} VALD (gestão manual) — ' + valdList.length + ' campanha(s) ativa(s) hoje. Robô NÃO mexe; você decide:\n\n' + linesV.join('\n\n'));
          try { await env.RULES_KV.put('valdDay', today); } catch (e) {}
        }
      }
      /* AVISO "Robô REMOVERIA o limite" REMOVIDO (24/09) — o robô não remove mais (você remove manual) e
         disparava falso p/ campanha nem limitada. */
      /* REATIVAR: pausadas ha >= pauseAlertMin(30) min c/ ROAS > reactRoas(1,4), repete a cada alertRepeatMin(30). */
      var linesR = [];
      for (var ri = 0; ri < reactList.length; ri++) {
        var rr = reactList[ri];
        var rk = rr.id + ':react';
        if (canSend(rk)) { linesR.push('• ' + rr.name + '\n   pausada ha ~' + rr.mins + ' min · ROAS ' + rr.roas.toFixed(2) + ' — vale REATIVAR'); newSent[rk] = nowT; }
      }
      if (linesR.length) {
        var showR = linesR.slice(0, 25);
        if (linesR.length > 25) showR.push('…e mais ' + (linesR.length - 25) + ' campanha(s).');
        await sendTelegram(env, '⏰ REATIVAR — ' + linesR.length + ' campanha(s) pausada(s) ha >' + RULES.pauseAlertMin + ' min com ROAS > ' + RULES.reactRoas + ':\n\n' + showR.join('\n\n'));
      }
      /* 🚫 AVISO "CBO DIÁRIO caro sem venda" REMOVIDO (pedido do usuário 01/10). */
      var _nsStr = JSON.stringify(newSent); /* 25/11: só grava tgSent se MUDOU (novo envio/poda) — antes gravava TODA rodada (288/dia). Economia ~250 escritas KV/dia no plano Free, sem efeito visível. */
      if (_nsStr !== (ss || '{}')) { try { await env.RULES_KV.put('tgSent', _nsStr); } catch (e) {} }

      /* CONTA BLOQUEADA (status 2) que gastou nos ult. 7 dias -> avisa 1x SO (ate a conta voltar a ativa).
         Anti-spam separado do tgSent (nao e por dia): KV 'blockedNotified' = { id: true }. */
      var bNotif = {}; try { var bs = await env.RULES_KV.get('blockedNotified'); if (bs) { var bj = JSON.parse(bs); if (bj && typeof bj === 'object') bNotif = bj; } } catch (e) {}
      var bDirty = false;
      /* reseta o "ja avisei" das contas que voltaram a ATIVA (status 1) -> se bloquear de novo, avisa de novo. */
      Object.keys(bNotif).forEach(function (id) { if (ACCT_STATUS[id] === 1) { delete bNotif[id]; bDirty = true; } });
      var linesB = [];
      for (var bi = 0; bi < BLOCKED.length; bi++) {
        var ba = BLOCKED[bi];
        if (!bNotif[ba.id]) { linesB.push('• ' + ba.name + '\n   gastou $' + ba.spend7d + ' nos ult. 7 dias'); bNotif[ba.id] = today; bDirty = true; }
      }
      if (linesB.length) {
        var showB = linesB.slice(0, 25);
        if (linesB.length > 25) showB.push('…e mais ' + (linesB.length - 25) + ' conta(s).');
        await sendTelegram(env, '\u{1F6AB} CONTA BLOQUEADA — ' + linesB.length + ' conta(s) que estava(m) gastando:\n\n' + showB.join('\n\n'));
      }
      if (bDirty) { try { await env.RULES_KV.put('blockedNotified', JSON.stringify(bNotif)); } catch (e) {} }

      /* ── ANÚNCIO REJEITADO/DESATIVADO pela Meta: avisa no Telegram com CAMPANHA + ANÚNCIO + MOTIVO.
         **UMA VEZ SÓ por anúncio** (o Emerson pediu: nada de duplicado). O KV 'adRejNotified' é um
         registro PERMANENTE { adId: timestamp } — se o adId já está lá, NUNCA avisa de novo (não importa
         se muda de WITH_ISSUES p/ DISAPPROVED nem se recupera e cai de novo). MERGE (mantém os antigos),
         então a consistência eventual do KV não re-notifica. Dedup também DENTRO do ciclo (seen) caso o
         mesmo adId volte 2x na varredura. Poda registros > 90 dias p/ não crescer sem fim. ── */
      var rejRes = await checkAdRejections(env, camps.concat(DAILY_CAMPS));
      var rejList = rejRes.problems || [];
      var activeIds = rejRes.actives || [];
      DIAG.adRej = rejList.length;
      var rNotif = {}; try { var rs = await env.RULES_KV.get('adRejNotified'); if (rs) { var rj = JSON.parse(rs); if (rj && typeof rj === 'object') rNotif = rj; } } catch (e) {}
      var rejDirty = false;
      /* EPISÓDIO: anúncio voltou a ATIVO -> limpa o registro. Se quebrar DE NOVO depois, re-notifica. */
      activeIds.forEach(function (aid) { if (rNotif[aid] != null) { delete rNotif[aid]; rejDirty = true; } });
      var STLABEL = { 'DISAPPROVED': 'REJEITADO', 'WITH_ISSUES': 'com problema (precisa atualizar)', 'PENDING_REVIEW': 'em análise', 'IN_PROCESS': 'em processamento', 'PENDING_BILLING_INFO': 'pendência de pagamento' };
      var linesRej = [], seenRej = {};
      for (var rji = 0; rji < rejList.length; rji++) {
        var rd = rejList[rji];
        if (seenRej[rd.adId]) continue;        /* mesmo anúncio 2x no mesmo ciclo */
        seenRej[rd.adId] = true;
        var prev = rNotif[rd.adId];
        /* NOTIFICA ao SAIR do ativo p/ um status-problema NOVO (ou ao MUDAR de status-problema). Mesmo status
           já avisado neste episódio -> pula (não repete). */
        if (prev && prev.st === rd.status) continue;
        rNotif[rd.adId] = { st: rd.status, ts: nowT }; rejDirty = true;
        var stTxt = STLABEL[rd.status] || rd.status;
        linesRej.push('• Campanha: ' + rd.campName + '\n   Anúncio: ' + rd.adName + '\n   Status: SAIU DO ATIVO → ' + stTxt + '\n   Motivo: ' + (rd.reason || '(não informado pela Meta)'));
      }
      if (linesRej.length) {
        var showRej = linesRej.slice(0, 20);
        if (linesRej.length > 20) showRej.push('…e mais ' + (linesRej.length - 20) + ' anúncio(s).');
        await sendTelegram(env, '\u{1F6D1} Anúncio(s) que SAÍRAM do ATIVO (problema da Meta) — ' + linesRej.length + ' novo(s):\n\n' + showRej.join('\n\n'));
      }
      if (rejDirty) {
        /* poda entradas órfãs > 30 dias (anúncio excluído que nunca voltou a ativo) p/ não crescer sem fim. */
        var cutRej = nowT - 30 * 86400000;
        var cleanRej = {}; Object.keys(rNotif).forEach(function (k) { var v = rNotif[k]; if (v && typeof v === 'object' && v.ts >= cutRej) cleanRej[k] = v; });
        try { await env.RULES_KV.put('adRejNotified', JSON.stringify(cleanRej)); } catch (e) {}
      }
    } catch (e) { DIAG.tgErr = String((e && e.message) || e); }
  }
  /* LIMITE DE MADRUGADA: aplica o teto na janela (00:00-07:00 BR) e remove depois — automatico, 1x/dia. */
  /* 🚫 REGRA DE MADRUGADA DESATIVADA (pedido do usuário 28/09): o robô NUNCA aplica limite de gasto sozinho.
     O LIMITE DE GASTO agora é 100% MANUAL, pelos botões do dash. runMadrugada fica no código mas não é chamado. */
  DIAG.mad = { disabled: true, note: 'regra automática de madrugada DESATIVADA — limite de gasto só manual no dash' };
  DIAG.blocked = BLOCKED.length; /* visivel no /run */

  /* ===== REGRA ÚNICA (08/11): PAUSAR / REATIVAR por ROAS — só campanhas com >=1 venda =====
     ATIVA & vendas>=minSales & gasto>=minSpend & ROAS<thr  -> PAUSA.
     PAUSADA PELO ROBÔ (KV roboPaused) & vendas>=minSales & ROAS>=thr -> REATIVA.
     • Reativa SÓ o que o robô pausou (nunca o que o usuário pausou na mão).
     • Cooldown anti-ping-pong (coolMs) entre mudanças na MESMA campanha.
     • Só em `camps` (CBO vitalício). Pula CP_VALD (gestão manual) e NÃO toca DAILY_CAMPS.
     • Escreve só em applyMode=live; em dry só mostra no /run (DIAG.roasRule.wouldPause/wouldReact).
     • ROAS = receita REAL do RedTrack (c._rev, em USD) / gasto. SEM valor fixo por venda (18/11): comissão
       varia ($120–$230), então usar 120 fixo distorcia o ROAS e pausava campanha boa / reativava ruim. Se a
       receita real ainda não chegou (rev=0 com venda contada), o robô NÃO age (entra em DIAG.roasRule.noRev).
     • LIMIAR POR HORÁRIO (18/11, pedido Emerson): MADRUGADA 00h–08h BR = thrNight(1.7; era 2.0 — baixado 28/11);
       resto do dia 08h–00h = thrDay(1.5; era 1.6 — baixado 30/11). Pausa abaixo / reativa acima do limiar DAQUELA hora.
       Janela e limiares configuráveis: R_RR_ROAS(1.5 dia 08h-00h), R_RR_ROAS_NIGHT(1.7 madrugada 00h-08h), R_RR_NIGHT_START(0), R_RR_NIGHT_END(8). */
  try {
    var _rn = function (k, d) { var v = parseFloat(env[k]); return isFinite(v) ? v : d; };
    var _rrHour = brHour();
    var _rrNS = _rn('R_RR_NIGHT_START', 0), _rrNE = _rn('R_RR_NIGHT_END', 8);
    var _rrNight = (_rrNS < _rrNE) ? (_rrHour >= _rrNS && _rrHour < _rrNE) : (_rrHour >= _rrNS || _rrHour < _rrNE);
    var _rrThrDay = _rn('R_RR_ROAS', 1.5), _rrThrNight = _rn('R_RR_ROAS_NIGHT', 1.7);
    var RR = { thr: _rrNight ? _rrThrNight : _rrThrDay, thrDay: _rrThrDay, thrNight: _rrThrNight, night: _rrNight, hour: _rrHour, winStart: _rrNS, winEnd: _rrNE, minSpend: _rn('R_RR_MINSPEND', 30), minSales: _rn('R_RR_MINSALES', 1), coolMs: _rn('R_RR_COOLDOWN', 60) * 60000, maxFlips: _rn('R_RR_MAXFLIPS', 20), noSale: RULES.noSaleSpend, lowAlertMs: _rn('R_RR_LOWALERT_MIN', 30) * 60000, noSaleMemoEarly: _rn('R_NOSALE_MEMO_EARLY', 30), noSaleMemoLate: _rn('R_NOSALE_MEMO_LATE', 15), noSaleT2Night: _rn('R_NOSALE_T2_NIGHT', 40), noSaleNight: _rn('R_NOSALE_NIGHT', 40), noSaleNightHi: _rn('R_NOSALE_NIGHT_HI', 60), noSaleNightProvenRoas: _rn('R_NOSALE_NIGHT_PROVEN', 1.5) };
    /* 🛑 RÉGUA de sem-venda POR HORÁRIO + CONDICIONAL (pedido 30/11 + 01/12):
       • DIA (08h-00h) → padrão RR.noSale ($50, env R_NOSALESPEND).
       • MADRUGADA (janela RR.night = 00h-08h BR):
           - campanha com ROAS dos últimos 3 dias > 1,5 (noSaleNightProvenRoas, env R_NOSALE_NIGHT_PROVEN)
             tem "direito de rodar" até $60 (noSaleNightHi, env R_NOSALE_NIGHT_HI) sem venda;
           - as demais pausam em $40 (noSaleNight, env R_NOSALE_NIGHT).
       ROAS 3d = c._roas3d (RedTrack last_3d, buscado só na madrugada; se 0/sem dado → NÃO ganha o fôlego, fica $40).
       Substituiu (30/11) as regras por NOME de 25/11 (MEMO 30/15, T2 40). Campos noSaleMemoEarly/Late e T2Night
       ficam no RR caso queira restaurar as regras por nome. Recebe a campanha (cc) p/ ler o _roas3d. */
    var _nsThrFor = function (cc) {
      if (!RR.night) return RR.noSale;                 /* dia = $50 */
      var _r3 = (cc && cc._roas3d) || 0;
      return _r3 > RR.noSaleNightProvenRoas ? RR.noSaleNightHi : RR.noSaleNight; /* ROAS3d>1,5 → $60; senão $40 */
    };
    /* 🚫 APLICAÇÃO BLOQUEADA (pedido 02/12): as regras ficam registradas e só SIMULAM (DIAG.wouldPause/wouldReact),
       NÃO pausam/reativam de verdade — mesmo em live — até o Emerson recriar as regras. Reativar: env R_APPLY_OFF='off'. */
    var _applyBlocked = (env.R_APPLY_OFF || 'on') !== 'off';
    var rrLive = (applyMode === 'live') && !_applyBlocked;
    var roboPaused = {}; try { var _rp = await env.RULES_KV.get('roboPaused'); if (_rp) { var _rpj = JSON.parse(_rp); if (_rpj && typeof _rpj === 'object') roboPaused = _rpj; } } catch (e) {}
    var rrLast = {}; try { var _rl = await env.RULES_KV.get('roasRuleAt'); if (_rl) { var _rlj = JSON.parse(_rl); if (_rlj && typeof _rlj === 'object') rrLast = _rlj; } } catch (e) {}
    /* Dedup PRÓPRIO dos avisos (a cada RR.lowAlertMs = 30 min — pedido 25/11), separado do cooldown de pausa (60 min).
       CHAVE POR REGRA: cc.id+':roas' (aviso ROAS<limiar) e cc.id+':ns' (aviso SEM venda) — uma regra NÃO segura a
       outra. REATIVAR é outra regra (chave :react, ver reactList) e dispara na hora, independente destes 30 min. */
    var rrLowLast = {}; try { var _rll = await env.RULES_KV.get('roasLowAt'); if (_rll) { var _rllj = JSON.parse(_rll); if (_rllj && typeof _rllj === 'object') rrLowLast = _rllj; } } catch (e) {}
    var rrNow = Date.now(), rrDirty = false, rrLowDirty = false, rrFlips = 0, rrPaused = [], rrReact = [], rrWouldP = [], rrWouldR = [], rrNoRev = [], rrOffAlert = [], rrNoSaleAlert = [];
    for (var ri = 0; ri < camps.length && rrFlips < RR.maxFlips; ri++) {
      var cc = camps[ri];
      if ((cc.name || '').toUpperCase().indexOf('VALD') >= 0) continue; /* CP_VALD = gestão manual */
      var st = (cc.effective_status || cc.status || '').toUpperCase();
      var sales = cc._sales || 0, spend = cc._spendToday || 0;
      var rev = cc._rev || 0;                  /* RECEITA REAL do RedTrack (USD) — SEM valor fixo. Comissão varia ($120–$230). */
      var hasRev = rev > 0;                     /* só decide com receita real; sem ela NÃO age (venda contada mas revenue não sincronizou ainda). */
      var roas = (spend > 0 && hasRev) ? rev / spend : 0;
      var coolOk = (rrNow - (rrLast[cc.id] || 0)) >= RR.coolMs;
      /* SEM receita real (rev=0) mas com venda contada: registra e NÃO toca (evita pausar boa / reativar ruim por falta de dado). */
      if (sales >= RR.minSales && !hasRev) { rrNoRev.push(cc.name + ' (' + sales + 'v, gasto $' + Math.round(spend) + ' — receita RedTrack ainda 0)'); continue; }
      /* 🛑 PAUSAR SEM VENDA: ACTIVE, 0 venda hoje, gasto >= RR.noSale ($60) e RedTrack OK no ciclo -> PAUSA de vez.
         Precisa cc._rtOk (se a busca do RedTrack falhou, vendas=0 é falso e pausaria todo mundo). NÃO reativa
         sozinho (a reativação exige venda, que campanha pausada não tem). Respeita cooldown/maxFlips. */
      var _nsThr = _nsThrFor(cc); /* régua: dia $50; madrugada $60 se ROAS3d>1,5, senão $40 */
      if (st === 'ACTIVE' && sales === 0 && cc._rtOk && spend >= _nsThr) {
        rrWouldP.push(cc.name + ' (SEM venda, gasto $' + Math.round(spend) + ' >= $' + _nsThr + ')');
        var _nsPausedNow = false;
        if (rrLive && coolOk) {
          try { await withTokenFallback(tokens, cc._tk, (function (id) { return function (tk) { return postForm(id, tk, { status: 'PAUSED' }); }; })(cc.id)); }
          catch (eNS) { DIAG.rrErr = String((eNS && eNS.message) || eNS); continue; }
          roboPaused[cc.id] = { ts: rrNow, day: today, name: cc.name, noSale: true }; rrLast[cc.id] = rrNow; rrDirty = true;
          await new Promise(function (r) { setTimeout(r, 250); });
          rrFlips++; rrPaused.push({ name: cc.name, id: cc.id, roas: 0, spend: Math.round(spend), sales: 0, noSale: true, thr: _nsThr });
          _nsPausedNow = true;
        }
        /* AVISO SEM venda (repete a cada 30 min por campanha NESTA regra, COM ID) p/ quem NÃO foi pausada agora — em live E em dry (pedido 23/11, 30min 25/11). Chave :ns (própria da regra sem-venda). */
        if (!_nsPausedNow && (rrNow - (rrLowLast[cc.id + ':ns'] || 0)) >= RR.lowAlertMs) {
          rrLowLast[cc.id + ':ns'] = rrNow; rrLowDirty = true;
          rrNoSaleAlert.push({ name: cc.name, id: cc.id, spend: Math.round(spend), thr: _nsThr });
        }
        continue;
      }
      /* PAUSAR por ROAS baixo (< RR.thr: 1,5 dia 08h-00h / 1,7 madrugada 00h-08h).
         LIVE + cooldown-ok: PAUSA + avisa "PAUSADO" (com ID). Quem NÃO foi pausada agora (regra desligada=dry,
         ou live mas em cooldown/limite de flips): AVISA "ROAS < limiar" a cada RR.lowAlertMs (30 min) COM O ID
         (pedido 22/11/23/11), em QUALQUER modo. */
      if (st === 'ACTIVE' && sales >= RR.minSales && spend >= RR.minSpend && hasRev && roas < RR.thr) {
        rrWouldP.push(cc.name + ' (ROAS ' + roas.toFixed(2) + ', ' + sales + 'v, receita $' + Math.round(rev) + ', gasto $' + Math.round(spend) + ')');
        var _pausedNow = false;
        if (rrLive && coolOk) {
          try { await withTokenFallback(tokens, cc._tk, (function (id) { return function (tk) { return postForm(id, tk, { status: 'PAUSED' }); }; })(cc.id)); }
          catch (eP) { DIAG.rrErr = String((eP && eP.message) || eP); continue; }
          roboPaused[cc.id] = { ts: rrNow, day: today, name: cc.name, roas: +roas.toFixed(2) }; rrLast[cc.id] = rrNow; rrDirty = true;
          await new Promise(function (r) { setTimeout(r, 250); });
          rrFlips++; rrPaused.push({ name: cc.name, id: cc.id, roas: +roas.toFixed(2), spend: Math.round(spend), sales: sales });
          _pausedNow = true;
        }
        /* AVISO ROAS<limiar (repete a cada 30 min por campanha NESTA regra) p/ quem NÃO foi pausada agora — em live E em dry. Chave :roas (própria da regra de ROAS). */
        if (!_pausedNow && (rrNow - (rrLowLast[cc.id + ':roas'] || 0)) >= RR.lowAlertMs) {
          rrLowLast[cc.id + ':roas'] = rrNow; rrLowDirty = true;
          rrOffAlert.push({ name: cc.name, id: cc.id, roas: +roas.toFixed(2), spend: Math.round(spend), sales: sales });
        }
        continue;
      }
      /* REATIVAR (só as que o robô pausou) */
      if (st !== 'ACTIVE' && roboPaused[cc.id] && sales >= RR.minSales && hasRev && roas >= RR.thr) {
        rrWouldR.push(cc.name + ' (ROAS ' + roas.toFixed(2) + ', receita $' + Math.round(rev) + ')');
        if (!coolOk) continue;
        if (rrLive) {
          try { await withTokenFallback(tokens, cc._tk, (function (id) { return function (tk) { return postForm(id, tk, { status: 'ACTIVE' }); }; })(cc.id)); }
          catch (eR) { DIAG.rrErr = String((eR && eR.message) || eR); continue; }
          delete roboPaused[cc.id]; rrLast[cc.id] = rrNow; rrDirty = true;
          await new Promise(function (r) { setTimeout(r, 250); });
        }
        rrFlips++; rrReact.push({ name: cc.name, roas: +roas.toFixed(2), spend: Math.round(spend), sales: sales });
        continue;
      }
    }
    if (rrDirty) {
      var _cut7 = rrNow - 7 * 86400000;
      var _cRP = {}; Object.keys(roboPaused).forEach(function (k) { var v = roboPaused[k]; if (v && v.ts >= _cut7) _cRP[k] = v; });
      var _cL = {}; Object.keys(rrLast).forEach(function (k) { if (rrLast[k] >= _cut7) _cL[k] = rrLast[k]; });
      try { await env.RULES_KV.put('roboPaused', JSON.stringify(_cRP)); } catch (e) {}
      try { await env.RULES_KV.put('roasRuleAt', JSON.stringify(_cL)); } catch (e) {}
    }
    if (rrLowDirty) {
      var _cutL = rrNow - 86400000; /* guarda só 1 dia o dedup do aviso de 10min */
      var _cLL = {}; Object.keys(rrLowLast).forEach(function (k) { if (rrLowLast[k] >= _cutL) _cLL[k] = rrLowLast[k]; });
      try { await env.RULES_KV.put('roasLowAt', JSON.stringify(_cLL)); } catch (e) {}
    }
    DIAG.roasRule = { mode: applyMode, thr: RR.thr, thrDay: RR.thrDay, thrNight: RR.thrNight, night: RR.night, brHour: RR.hour, window: 'noite ' + RR.winStart + 'h-' + RR.winEnd + 'h BR', minSpend: RR.minSpend, minSales: RR.minSales, noSale: RR.noSale, noSaleReguas: { dia: RR.noSale, madrugada_padrao: RR.noSaleNight, madrugada_roas3d_acima: RR.noSaleNightHi, roas3d_min: RR.noSaleNightProvenRoas }, rt3dCache: DIAG.rt3dCache || null, rt3dRows: (DIAG.rt3dRows != null ? DIAG.rt3dRows : null), cooldownMin: RR.coolMs / 60000, pausou: rrPaused.length, reativou: rrReact.length, semReceita: rrNoRev.length, offAlert: rrOffAlert.length, noSaleAlert: rrNoSaleAlert.length, lowAlertMin: RR.lowAlertMs / 60000, wouldPause: rrWouldP.slice(0, 25), wouldReact: rrWouldR.slice(0, 25), offAlertList: rrOffAlert.slice(0, 25), noSaleAlertList: rrNoSaleAlert.slice(0, 25), noRev: rrNoRev.slice(0, 25) };
    var _rrTag = RR.night ? ' 🌙madrugada' : '';
    var _rrPRoas = rrPaused.filter(function (x) { return !x.noSale; });
    var _rrPNoSale = rrPaused.filter(function (x) { return x.noSale; });
    if (rrLive && _rrPRoas.length && env.TG_TOKEN) await sendTelegram(env, '⏸️ PAUSADO por ROAS baixo (< ' + RR.thr + _rrTag + ') — ' + _rrPRoas.length + ' campanha(s):\n\n' + _rrPRoas.slice(0, 25).map(function (x) { return '• ' + x.name + '\n   ROAS ' + x.roas + ' · gasto $' + x.spend + ' · ' + x.sales + ' venda(s)\n   ID: ' + x.id; }).join('\n\n'));
    /* 🔔 AVISO ROAS < limiar (a cada 30 min por campanha, COM ID) — campanhas abaixo do limiar que NÃO foram pausadas agora.
       Em DRY = regra desligada (pausar na mão). Em LIVE = o robô vai pausar mas está em cooldown/limite. Vale os 2 modos. */
    if (rrOffAlert.length && env.TG_TOKEN) await sendTelegram(env, '⚠️ ROAS < ' + RR.thr + _rrTag + (rrLive ? '' : ' — REGRA DESLIGADA (pausar na mão?)') + ' — ' + rrOffAlert.length + ' campanha(s):\n\n' + rrOffAlert.slice(0, 25).map(function (x) { return '• ' + x.name + '\n   ROAS ' + x.roas + ' · gasto $' + x.spend + ' · ' + x.sales + ' venda(s)\n   🆔 ' + x.id; }).join('\n\n'));
    if (rrLive && _rrPNoSale.length && env.TG_TOKEN) await sendTelegram(env, '🛑 PAUSADO SEM venda — ' + _rrPNoSale.length + ' campanha(s):\n\n' + _rrPNoSale.slice(0, 25).map(function (x) { return '• ' + x.name + '\n   gasto $' + x.spend + ' ≥ $' + (x.thr != null ? x.thr : RR.noSale) + ' · 0 venda\n   ID: ' + x.id; }).join('\n\n'));
    /* 🔔 AVISO SEM venda (a cada 30 min por campanha, COM ID) — sem venda e NÃO foi pausada agora (dry, ou live em cooldown/limite). Régua por campanha (MEMO/T2/horário). */
    if (rrNoSaleAlert.length && env.TG_TOKEN) await sendTelegram(env, '🛑 SEM venda' + (rrLive ? '' : ' (regra DESLIGADA — pausar na mão?)') + ' — ' + rrNoSaleAlert.length + ' campanha(s):\n\n' + rrNoSaleAlert.slice(0, 25).map(function (x) { return '• ' + x.name + '\n   gasto $' + x.spend + ' ≥ $' + (x.thr != null ? x.thr : RR.noSale) + ' · 0 venda\n   🆔 ' + x.id; }).join('\n\n'));
    if (rrLive && rrReact.length && env.TG_TOKEN) await sendTelegram(env, '▶️ REATIVADO — ROAS acima de ' + RR.thr + _rrTag + ' — ' + rrReact.length + ' campanha(s):\n\n' + rrReact.slice(0, 25).map(function (x) { return '• ' + x.name + '\n   ROAS ' + x.roas + ' · gasto $' + x.spend + ' · ' + x.sales + ' venda(s)'; }).join('\n\n'));
  } catch (e) { DIAG.roasRuleErr = String((e && e.message) || e); }

  /* ====== RASTREADOR DE MUDANCA DE BID (pedido 05/12, revisto 07/12) ==================================
     Quando o Emerson muda o BID (lance) de uma campanha, manda UMA UNICA mensagem limpa no Telegram do
     DASH 1 (bot principal, force=true p/ furar o silencio do modo passivo) pedindo p/ acompanhar o ROAS
     nos marcos +1h/+2h/+3h/+6h. SO BID — status/termino/orcamento NAO entram. 1 msg por mudanca, sem
     poluir (nao dispara 4x). Liga/desliga: env R_CHGALERT (default on). KV chgSnap guarda a ultima
     assinatura de BID por campanha; so grava quando muda algo (nao estoura a cota do plano Free). ====== */
  if ((env.R_CHGALERT || 'on') !== 'off' && env.TG_TOKEN && env.TG_CHAT) {
    try {
      /* assinatura do BID = bids (em centavos) dos conjuntos ATIVOS, unicos e ordenados. */
      var _bidSig = function (c) {
        var seen = {}, bids = [];
        (c._adsets || []).forEach(function (s) {
          if ((s.effective_status || '').toUpperCase() !== 'ACTIVE') return;
          var b = (s.bid_amount != null && s.bid_amount !== '') ? String(s.bid_amount) : '';
          if (b === '' || seen[b]) return; seen[b] = true; bids.push(b);
        });
        bids.sort(); return bids.join(',');
      };
      var _fmtBid = function (sig) {
        if (!sig) return 'sem cap';
        return sig.split(',').map(function (v) { return '$' + (parseInt(v, 10) / 100).toFixed(2); }).join(' / ');
      };
      var _snap = {}; try { var _ss = await env.RULES_KV.get('chgSnap'); if (_ss) { var _sj = JSON.parse(_ss); if (_sj && typeof _sj === 'object') _snap = _sj; } } catch (e) {}
      var _snapDirty = false, _chgMsgs = [];
      camps.forEach(function (c) {
        var cur = _bidSig(c);
        var had = (c.id in _snap), old = _snap[c.id];
        if (!had) { _snap[c.id] = cur; _snapDirty = true; return; } /* 1a vez: so semeia, sem avisar */
        if (old === cur) return;
        _snap[c.id] = cur; _snapDirty = true;
        /* avisa SO em mudanca REAL de bid: os dois lados com cap (ignora pausar/reativar, onde um lado fica "sem cap"). */
        if (old && cur) {
          _chgMsgs.push(
            '🔔 ACOMPANHAR BID\n' +
            '━━━━━━━━━━━━━━━\n' +
            '📣 ' + (c.name || ('#' + c.id)) + '\n' +
            '🆔 ' + c.id + '\n\n' +
            'Você mudou o BID: ' + _fmtBid(old) + ' → ' + _fmtBid(cur) + '\n\n' +
            'Acompanhe o ROAS dela e revise nos marcos:\n' +
            '⏱️ +1h  ·  +2h  ·  +3h  ·  +6h'
          );
        }
      });
      for (var _mi = 0; _mi < _chgMsgs.length; _mi++) { await sendTelegram(env, _chgMsgs[_mi], true); }
      if (_snapDirty) { try { await env.RULES_KV.put('chgSnap', JSON.stringify(_snap)); } catch (e) {} }
      DIAG.chgAlert = { tracked: camps.length, bidChanges: _chgMsgs.length };
    } catch (e) { DIAG.chgAlertErr = String((e && e.message) || e); }
  }

  var log = { at: new Date().toISOString(), mode: applyMode, mood: moodObj.mood, moodRoas: +moodObj.roas.toFixed(2), count: camps.length, diag: DIAG, actions: actions };
  try { await env.RULES_KV.put('lastRun', JSON.stringify(log)); } catch (e) {}
  return log;
}

var CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' };
function jsonResp(obj) { return new Response(JSON.stringify(obj), { headers: Object.assign({ 'content-type': 'application/json' }, CORS) }); }

/* Encaminha UMA venda pro UTMify 2 (Dash 2). Token vem do KV `utmify2_token` (não é var, p/ não estourar o limite
   de 64 vars do worker). Só JVZoo. Atribui campanha/conjunto/anúncio pelos utm_*. Falha silenciosa (não trava o postback). */
async function forwardUtmify(env, p) {
  var tok; try { tok = await env.RULES_KV.get('utmify2_token'); } catch (e) {}
  if (!tok) return;
  var cents = Math.round(Math.abs(p.amt || 0) * 100);
  var mail = (String(p.saleId || '').replace(/[^A-Za-z0-9]/g, '').toLowerCase() || ('jv' + Date.now())) + '@jvzoo.sale';
  var payload = {
    orderId: String(p.saleId), platform: 'JVZoo', paymentMethod: 'credit_card',
    status: p.refund ? 'refunded' : 'paid',
    createdAt: p.createdAt, approvedDate: p.refund ? null : p.createdAt, refundedAt: p.refund ? p.createdAt : null,
    customer: { name: 'Cliente JVZoo', email: mail, phone: null, document: null, country: (/^[A-Z]{2}$/.test(p.co || '') ? p.co : 'US') },
    products: [{ id: 'jvzoo', name: (p.prod || 'JVZoo'), planId: null, planName: null, quantity: 1, priceInCents: cents }],
    trackingParameters: { src: p.src || null, sck: null, utm_source: p.utmSrc || null, utm_campaign: p.utmc || null, utm_medium: p.utmMed || null, utm_content: p.utmct || null, utm_term: p.utmTerm || null },
    commission: { totalPriceInCents: cents, gatewayFeeInCents: 0, userCommissionInCents: cents, currency: (p.cur || 'USD') },
    isTest: false
  };
  try { await fetch('https://api.utmify.com.br/api-credentials/orders', { method: 'POST', headers: { 'x-api-token': tok, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }); } catch (e) {}
}

/* ============ WEB PUSH (VAPID + aes128gcm — RFC 8291/8292) ============ */
function b64uToBytes(s){ s = String(s||'').replace(/-/g,'+').replace(/_/g,'/'); while(s.length%4) s+='='; var bin=atob(s); var b=new Uint8Array(bin.length); for(var i=0;i<bin.length;i++) b[i]=bin.charCodeAt(i); return b; }
function bytesToB64u(buf){ var b=new Uint8Array(buf), s=''; for(var i=0;i<b.length;i++) s+=String.fromCharCode(b[i]); return btoa(s).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,''); }
function wpStr(s){ return new TextEncoder().encode(s); }
function wpCat(arrs){ var len=0; arrs.forEach(function(a){ len+=a.length; }); var out=new Uint8Array(len), o=0; arrs.forEach(function(a){ out.set(a,o); o+=a.length; }); return out; }
async function wpEncrypt(p256dhB64, authB64, payloadBytes){
  var uaPub = b64uToBytes(p256dhB64), auth = b64uToBytes(authB64);
  var salt = crypto.getRandomValues(new Uint8Array(16));
  var eph = await crypto.subtle.generateKey({name:'ECDH', namedCurve:'P-256'}, true, ['deriveBits']);
  var asPub = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
  var uaKey = await crypto.subtle.importKey('raw', uaPub, {name:'ECDH', namedCurve:'P-256'}, false, []);
  var ecdh = new Uint8Array(await crypto.subtle.deriveBits({name:'ECDH', public: uaKey}, eph.privateKey, 256));
  var ecdhKey = await crypto.subtle.importKey('raw', ecdh, 'HKDF', false, ['deriveBits']);
  var keyInfo = wpCat([wpStr('WebPush: info\0'), uaPub, asPub]);
  var ikm = new Uint8Array(await crypto.subtle.deriveBits({name:'HKDF', hash:'SHA-256', salt:auth, info:keyInfo}, ecdhKey, 256));
  var ikmKey = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  var cek = new Uint8Array(await crypto.subtle.deriveBits({name:'HKDF', hash:'SHA-256', salt:salt, info:wpStr('Content-Encoding: aes128gcm\0')}, ikmKey, 128));
  var nonce = new Uint8Array(await crypto.subtle.deriveBits({name:'HKDF', hash:'SHA-256', salt:salt, info:wpStr('Content-Encoding: nonce\0')}, ikmKey, 96));
  var content = wpCat([payloadBytes, new Uint8Array([2])]);
  var aesKey = await crypto.subtle.importKey('raw', cek, {name:'AES-GCM'}, false, ['encrypt']);
  var cipher = new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM', iv:nonce, tagLength:128}, aesKey, content));
  return wpCat([salt, new Uint8Array([0,0,0x10,0x00]), new Uint8Array([asPub.length]), asPub, cipher]);
}
/* ============================================================================
   🔑 CHAVES VAPID — LEIA ANTES DE DEPLOYAR (evita o push parar de novo)
   ----------------------------------------------------------------------------
   A chave PÚBLICA fica FIXA aqui embaixo (VAPID_PUBLIC_DEFAULT). Ela é PÚBLICA,
   não é segredo — pode ficar no código/repo. Assim um deploy pelo GitHub NUNCA
   mais zera a pública (era isso que derrubava o push: a var sumia no deploy).

   A chave PRIVADA (VAPID_PRIVATE_JWK) é SECRETA e o repo `meta-robo` é PÚBLICO —
   então ela NÃO pode ser escrita aqui. Setar na Cloudflare como SECRET (encriptado):
     Workers → meta-robo → Settings → Variables and Secrets → Add → tipo "Secret"
       Nome:  VAPID_PRIVATE_JWK
       Valor: { "kty":"EC","crv":"P-256","d":"...","x":"...","y":"..." }   (JWK)
   Secret SOBREVIVE a deploy (diferente de var comum). É por isso que, mesmo
   subindo pelo GitHub, ela não some mais. NÃO colar a privada neste arquivo.
   (Opcional: VAPID_SUBJECT = mailto: ou URL do site; já tem default.)
   ============================================================================ */
var VAPID_PUBLIC_DEFAULT = 'BG1w7yofw0vbpCIJkcd6xSbGOuXsrY35s5Ww5jzWI7dDTglApdYoJQ97PhZg1P897BhIJ5-x9Mw91zqJ6PYCUBw';
function vapidPub(env){ return (env && env.VAPID_PUBLIC) ? env.VAPID_PUBLIC : VAPID_PUBLIC_DEFAULT; }
async function wpVapid(env, endpoint){
  var aud = new URL(endpoint).origin;
  var header = bytesToB64u(wpStr(JSON.stringify({typ:'JWT', alg:'ES256'})));
  var payload = bytesToB64u(wpStr(JSON.stringify({ aud: aud, exp: Math.floor(Date.now()/1000)+43200, sub: env.VAPID_SUBJECT || 'https://emsmarkt.github.io/meta-dash-3/' })));
  var signingInput = header + '.' + payload;
  var jwk = (typeof env.VAPID_PRIVATE_JWK === 'string') ? JSON.parse(env.VAPID_PRIVATE_JWK) : env.VAPID_PRIVATE_JWK;
  var key = await crypto.subtle.importKey('jwk', { kty:'EC', crv:'P-256', d:jwk.d, x:jwk.x, y:jwk.y, ext:true }, {name:'ECDSA', namedCurve:'P-256'}, false, ['sign']);
  var sig = await crypto.subtle.sign({name:'ECDSA', hash:'SHA-256'}, key, wpStr(signingInput));
  return 'vapid t=' + signingInput + '.' + bytesToB64u(sig) + ', k=' + vapidPub(env);
}
async function sendWebPush(env, sub, payloadObj){
  try {
    /* Pública tem default no código; só a PRIVADA (Secret) é obrigatória. */
    if (!env.VAPID_PRIVATE_JWK) return { err:'no vapid (falta VAPID_PRIVATE_JWK como Secret na Cloudflare)' };
    var body = await wpEncrypt(sub.keys.p256dh, sub.keys.auth, wpStr(JSON.stringify(payloadObj)));
    var auth = await wpVapid(env, sub.endpoint);
    var r = await fetch(sub.endpoint, { method:'POST', headers: { 'Authorization': auth, 'Content-Encoding':'aes128gcm', 'Content-Type':'application/octet-stream', 'TTL':'86400' }, body: body });
    if (r.status === 404 || r.status === 410) return { gone:true, status:r.status };
    return { status: r.status };
  } catch(e){ return { err: String((e&&e.message)||e) }; }
}
async function pushAll(env, payloadObj){
  var sent=0, removed=0, errs=[], cursor;
  do {
    var lst = await env.RULES_KV.list({ prefix:'pushsub:', cursor:cursor, limit:1000 });
    for (var i=0;i<lst.keys.length;i++){
      var raw = await env.RULES_KV.get(lst.keys[i].name); if (!raw) continue;
      var sub; try { sub = JSON.parse(raw); } catch(e){ continue; }
      var res = await sendWebPush(env, sub, payloadObj);
      if (res.gone) { await env.RULES_KV.delete(lst.keys[i].name); removed++; }
      else if (res.status && res.status < 400) sent++;
      else if (res.err) errs.push(res.err);
    }
    cursor = lst.list_complete ? null : lst.cursor;
  } while (cursor);
  return { sent: sent, removed: removed, errs: errs.slice(0,3) };
}

export default {
  async scheduled(event, env, ctx) { ctx.waitUntil(run(env)); },
  async fetch(request, env, ctx) {
    var _u = new URL(request.url);
    var path = _u.pathname;
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });

    /* ========== POSTBACK DE VENDAS (Dash 2 — JVZoo + Cartpanda) ==========
       RECEPTOR: JVZoo/Cartpanda disparam aqui (GET) a cada venda. Pega a CAMPANHA do utm_campaign (vem "NOME|ID"
       -> fica o ID depois do último |), o VALOR, o ID da venda e o TIPO. Guarda em KV `pbsale:<diaBR>:<saleId>:<s|r>`
       (dedup por id de venda; refund/chargeback entra NEGATIVO). Ignora pedido de teste. Metadata leve p/ leitura
       rápida (sem 1 GET por chave). Opcional: se env.PB_KEY existir, exige ?k=<PB_KEY>. */
    if (path === '/pb' || path.indexOf('/pb/') === 0) {
      var q = _u.searchParams;
      if (env.PB_KEY && q.get('k') !== env.PB_KEY && path.indexOf('/pb/' + env.PB_KEY) !== 0) return new Response('forbidden', { status: 403, headers: CORS });
      /* ===== WEBHOOK HW (JSON POST, "todos eventos") =====
         A HW manda TODOS os eventos como JSON no corpo. Aqui tratamos SÓ o "Entrou no checkout" (IC) — a VENDA
         continua vindo pelo postback GET "Scalefy" (evitando contagem dupla). Enquanto calibramos os nomes dos
         campos, guardamos o payload CRU em `pbhookraw:*` (3 dias) p/ inspecionar via /pbhookraw e extrair certo.
         NÃO grava venda/push a partir do POST (evita lixo de $0 e duplicidade). */
      if (request.method === 'POST') {
        var hraw = ''; try { hraw = await request.text(); } catch (e) {}
        var hb = null; try { hb = JSON.parse(hraw); } catch (e) {}
        var hts = Date.now();
        try { await env.RULES_KV.put('pbhookraw:' + hts + ':' + Math.random().toString(36).slice(2, 7), (hraw || '').slice(0, 8000), { expirationTtl: 3 * 86400 }); } catch (e) {}
        /* Detecção best-effort do "Entrou no checkout" (vários nomes possíveis); grava IC se der p/ achar campanha. */
        try {
          var evName = String((hb && (hb.event || hb.type || hb.event_name || hb.eventType || (hb.data && hb.data.event))) || '').toLowerCase();
          var isCheckout = /checkout|entrou no checkout|initiate|order[_\s-]?form|cart/.test(evName);
          if (isCheckout) {
            var deep = function (o, keys) { if (!o || typeof o !== 'object') return ''; for (var kk in o) { if (!Object.prototype.hasOwnProperty.call(o, kk)) continue; var lk = kk.toLowerCase(); for (var j = 0; j < keys.length; j++) { if (lk === keys[j]) { var vv = o[kk]; if (vv != null && typeof vv !== 'object') return String(vv); } } if (o[kk] && typeof o[kk] === 'object') { var r = deep(o[kk], keys); if (r) return r; } } return ''; };
            var utmcH = deep(hb, ['utm_campaign', 'utmcampaign', 'campaign']);
            try { if (/%[0-9a-f]{2}/i.test(utmcH)) utmcH = decodeURIComponent(utmcH); } catch (e) {}
            utmcH = utmcH.replace(/%7C/ig, '|');
            var campIdH = (utmcH.split('|').pop() || '').trim();
            var sessH = deep(hb, ['id', 'session_id', 'sessionid', 'hcid', 'checkout_id', 'lead_id', 'order_id']) || ('h' + hts);
            if (campIdH && /^\d{4,}$/.test(campIdH)) {
              var dayH = brDatePlus(0);
              var kicH = 'pbic:' + dayH + ':' + campIdH + ':' + sessH.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
              try { await env.RULES_KV.put(kicH, '1', { expirationTtl: 70 * 86400, metadata: { c: campIdH, src: 'hook' } }); } catch (e) {}
            }
          }
        } catch (e) {}
        return new Response('OK', { headers: CORS });
      }
      var utmc = q.get('utm_campaign') || '';
      try { if (/%[0-9a-f]{2}/i.test(utmc)) utmc = decodeURIComponent(utmc); } catch (e) {} /* caso venha codificado (%7C) */
      utmc = utmc.replace(/%7C/ig, '|');
      var campId = (utmc.split('|').pop() || '').trim(); /* "NOME|ID" -> ID (último segmento); sem | -> usa tudo */
      /* AD: utm_content vem "AD6|120254079166760154::...tail..." -> fica o ID (último |, antes do ::). Só vale se for numérico. */
      var utmct = q.get('utm_content') || '';
      try { if (/%[0-9a-f]{2}/i.test(utmct)) utmct = decodeURIComponent(utmct); } catch (e) {}
      utmct = utmct.replace(/%7C/ig, '|');
      var adId = ((utmct.split('|').pop() || '').split('::')[0] || '').trim();
      if (!/^\d{6,}$/.test(adId)) adId = ''; /* só id de anúncio da Meta (numérico); senão deixa vazio */
      /* PAÍS: Cartpanda manda {country} (ex. "US"/"BR"). JVZoo às vezes manda country/ccountry. Normaliza em maiúsculas. */
      var co = (q.get('country') || q.get('ccountry') || q.get('cntry') || '').toString().trim().toUpperCase().slice(0, 4);
      /* VALOR = COMISSÃO DO AFILIADO (o usuário é afiliado): JVZoo `affiliate_amount`, Cartpanda `amount_affiliate`.
         `amount` é o que as URLs de postback mandam (já apontando pro macro do afiliado). Totais só como fallback. */
      var amount = parseFloat(q.get('amount') || q.get('affiliate_amount') || q.get('amount_affiliate') || q.get('payout') || q.get('transaction_amount') || q.get('total_price') || q.get('amount_net') || '0') || 0;
      var saleId = (q.get('order_id') || q.get('transaction_id') || q.get('pay_key') || q.get('txn') || q.get('random') || ('t' + Date.now())).toString();
      var type = (q.get('order_type') || q.get('transaction_type') || q.get('type') || 'sale').toLowerCase();
      var plat = (q.get('plat') || q.get('src') || (path.split('/')[2] || '')).toString();
      var cur = (q.get('currency') || 'USD').toString();
      var isTest = (q.get('is_test') || '').toString();
      var refund = /refund|chargeback|rfnd|cgbk|estorn|reembols|cancel|dispute|charge_back/.test(type);
      /* IC (InitiateCheckout / "order form visit") pela PLATAFORMA (HW) — SEM pixel/VTurb. A plataforma dispara
         um postback SEPARADO de checkout p/ este worker apontando p/ ...?ev=ic (ou ev=icq p/ IC QUALIFICADO).
         Também aceita event=, ic=1, icq=1 e nomes comuns (checkout/initiate/order_form/cart). NÃO é venda. */
      var evv = (q.get('ev') || q.get('event') || '').toString().toLowerCase();
      var isICq = evv === 'icq' || /qualif/.test(evv) || /^(1|true|yes|sim)$/i.test(q.get('icq') || '');
      var isIC  = isICq || evv === 'ic' || /checkout|initiate|order[_-]?form|cart/.test(evv) || /^(1|true|yes|sim)$/i.test(q.get('ic') || '');
      /* Campos extras p/ UTMify (atribuição por conjunto/anúncio): conjunto=utm_medium, origem=utm_source, termo, src, produto. */
      var utmMed = (q.get('utm_medium') || '').toString();
      var utmSrc = (q.get('utm_source') || 'FB').toString();
      var utmTerm = (q.get('utm_term') || '').toString();
      var srcv = (q.get('srcv') || q.get('vtid') || '').toString(); /* `src` puro é usado p/ `plat`; aqui pego srcv/vtid */
      var prodName = (q.get('product') || q.get('product_name') || '').toString();
      if (!/^(1|true|yes|sim)$/i.test(isTest)) {
        /* data: hoje (BR) por padrão; backfill pode mandar ?day=YYYY-MM-DD p/ a data histórica da venda. */
        var day = /^\d{4}-\d{2}-\d{2}$/.test(q.get('day') || '') ? q.get('day') : brDatePlus(0);
        /* CHECKOUT (IC/IC qualificado): grava em pbic (NÃO é venda) e sai. Dedup por vid/visitor/order. */
        if (isIC) {
          var vidI = (q.get('vid') || q.get('visitor') || q.get('visitor_id') || saleId).toString().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
          var kic = 'pbic:' + day + ':' + (campId || '0') + ':' + vidI;
          var mdic = { c: campId }; if (isICq) mdic.q = 1; if (adId) mdic.ad = adId; if (co) mdic.co = co;
          try { await env.RULES_KV.put(kic, isICq ? 'q' : '1', { expirationTtl: 70 * 86400, metadata: mdic }); } catch (e) {}
          return new Response('OK', { headers: CORS });
        }
        var amt = refund ? -Math.abs(amount) : amount;
        var rec = { camp: campId, amt: amt, cur: cur, type: type, plat: plat, refund: refund, utmc: utmc, utmct: utmct, ad: adId, co: co, sale: saleId, ts: Date.now() };
        var key = 'pbsale:' + day + ':' + saleId + ':' + (refund ? 'r' : 's');
        var md = { c: campId, a: amt, r: refund ? 1 : 0 }; /* metadata leve p/ leitura rápida */
        if (adId) md.ad = adId;
        if (co) md.co = co;
        try { await env.RULES_KV.put(key, JSON.stringify(rec), { expirationTtl: 70 * 86400, metadata: md }); } catch (e) {}
        /* ENCAMINHA AO VIVO p/ UTMify 2 — SÓ JVZoo (Dash 2). Cartpanda NÃO (já tem UTMify própria/integração). */
        if (/jvzoo/i.test(plat)) {
          var nowBR = new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 19).replace('T', ' '); /* data/hora BR p/ createdAt */
          ctx.waitUntil(forwardUtmify(env, {
            saleId: saleId, refund: refund, amt: amt, cur: cur, prod: prodName,
            src: srcv, utmSrc: utmSrc, utmc: utmc, utmMed: utmMed, utmct: utmct, utmTerm: utmTerm, createdAt: nowBR, co: co
          }));
        }
        /* 🔔 WEB PUSH no celular (app fechado) — só VENDA real (não estorno).
           RÓTULO = nome do PRODUTO (products[].name da plataforma) ou, se faltar, o NICHO tirado do nome da
           campanha (o [TAG] logo antes do [PAÍS], ex.: [PROST] [US] -> "PROST"). NUNCA a plataforma (plat). */
        if (!refund) {
          var saleVal = parseFloat(q.get('total_price') || q.get('transaction_amount') || q.get('amount_total') || '0') || 0;
          var wpMoney = function(v){ return (cur === 'BRL' ? 'R$ ' : 'US$ ') + (Number(v)||0).toLocaleString('pt-BR', { minimumFractionDigits:2, maximumFractionDigits:2 }); };
          var _nomeCamp = (utmc.indexOf('|') >= 0 ? utmc.split('|').slice(0, -1).join('|') : utmc).trim(); /* NOME (sem o |ID do fim) */
          var _nicheM = _nomeCamp.match(/\[([^\]\[]{2,30})\]\s*\[(?:US|CA|AU|NZ|UK|EUA|BR|[A-Z]{2}(?:\|[A-Z]{2})*)\]/i);
          var _label = (prodName || (_nicheM ? _nicheM[1].trim() : '')).toString().slice(0, 40);
          var wpTitle = '💰 Nova venda!' + (_label ? ' · ' + _label : '');
          var wpBody = (_label ? _label + ' · ' : '') + 'comissão ' + wpMoney(amount) + (saleVal > 0 ? ' · venda ' + wpMoney(saleVal) : '');
          ctx.waitUntil(pushAll(env, { title: wpTitle, body: wpBody, url: '/', tag: 'sale-' + saleId }));
        }
      }
      return new Response('OK', { headers: CORS }); /* JVZoo/Cartpanda só querem um 200 */
    }
    /* IC (InitiateCheckout / "order form visit"): PIXEL na página de CHECKOUT que o Emerson controla.
       Ex.: <img src="https://meta-robo.../ic?utm_campaign={{utm_campaign}}&vid=XYZ">. Lê o campId do
       utm_campaign (mesmo formato "NOME|ID" das vendas) e conta 1 por vid/dia/campanha (dedup pelo vid).
       Devolve um GIF 1x1 transparente p/ funcionar como <img>. */
    if (path === '/ic') {
      var qi = _u.searchParams;
      if (env.PB_KEY && qi.get('k') !== env.PB_KEY) return new Response('forbidden', { status: 403, headers: CORS });
      var utmci = qi.get('utm_campaign') || '';
      try { if (/%[0-9a-f]{2}/i.test(utmci)) utmci = decodeURIComponent(utmci); } catch (e) {}
      utmci = utmci.replace(/%7C/ig, '|');
      var campIdI = (utmci.split('|').pop() || '').trim();
      if (campIdI && /^\d{4,}$/.test(campIdI)) {
        var vid = (qi.get('vid') || ('v' + Date.now() + Math.random().toString(36).slice(2))).toString().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
        var dayI = /^\d{4}-\d{2}-\d{2}$/.test(qi.get('day') || '') ? qi.get('day') : brDatePlus(0);
        var keyI = 'pbic:' + dayI + ':' + campIdI + ':' + vid;
        try { await env.RULES_KV.put(keyI, '1', { expirationTtl: 70 * 86400, metadata: { c: campIdI } }); } catch (e) {}
      }
      /* GIF 1x1 transparente (base64) — serve como <img> sem erro visual. */
      var gif = Uint8Array.from(atob('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'), function (c) { return c.charCodeAt(0); });
      return new Response(gif, { headers: Object.assign({ 'content-type': 'image/gif', 'cache-control': 'no-store' }, CORS) });
    }
    /* LEITURA (Dash 2 lê): agrega as vendas por CAMPANHA no período. ?since=YYYY-MM-DD&until=YYYY-MM-DD (dia BR).
       Devolve { byCamp: { campId: { sales, revenue } } }. Usa a metadata do list (sem 1 GET por venda). */
    if (path === '/pbsales') {
      var _psSince = _u.searchParams.get('since') || brDatePlus(0);
      var _psUntil = _u.searchParams.get('until') || _psSince;
      var _psKey = 'pbsalesCache:' + _psSince + ':' + _psUntil;
      var _psTtl = parseInt(env.PB_CACHE_TTL || '300') || 300;
      /* CACHE (default 300s desde 25/11, era 120s): o dashboard faz poll a cada 60s em vários aparelhos; sem cache
         isso estoura o limite diário de list() E write() do KV (free=1000/dia cada) e derruba leitura de vendas E push.
         300s corta list+write dessa rota ~2,5x (a CONTAGEM do dash atualiza a cada 5min; o PUSH da venda segue
         instantâneo pelo /pb). Serve do cache (get, barato e compartilhado entre aparelhos) e só re-lista quando o
         cache vence. ?fresh=1 força re-listar. Ajustável por env PB_CACHE_TTL. */
      if (_u.searchParams.get('fresh') !== '1') {
        try { var _psC = await env.RULES_KV.get(_psKey); if (_psC) { var _pj = JSON.parse(_psC); _pj.cached = true; return jsonResp(_pj); } } catch (e) {}
      }
      try {
        var since = _psSince;
        var until = _psUntil;
        var days = [];
        var d0 = Date.parse(since + 'T00:00:00Z'), d1 = Date.parse(until + 'T00:00:00Z');
        if (isFinite(d0) && isFinite(d1) && d1 >= d0 && (d1 - d0) <= 370 * 86400000) { for (var tt = d0; tt <= d1; tt += 86400000) days.push(new Date(tt).toISOString().slice(0, 10)); } else days = [since];
        var byCamp = {};
        for (var di = 0; di < days.length; di++) {
          var cursor = undefined;
          do {
            var lst = await env.RULES_KV.list({ prefix: 'pbsale:' + days[di] + ':', cursor: cursor, limit: 1000 });
            (lst.keys || []).forEach(function (kk) {
              var md = kk.metadata || {};
              var c = (md.c != null && md.c !== '') ? md.c : '(sem campanha)';
              if (!byCamp[c]) byCamp[c] = { sales: 0, revenue: 0, ic: 0 };
              byCamp[c].revenue += (parseFloat(md.a) || 0);
              byCamp[c].sales += (md.r ? -1 : 1);
            });
            cursor = lst.list_complete ? null : lst.cursor;
          } while (cursor);
        }
        /* IC da PLATAFORMA (HW) via postback -> pbic:<dia>:<camp>:<vid>. Conta 1 por chave; metadata q=1 => QUALIFICADO. */
        for (var dj = 0; dj < days.length; dj++) {
          var cur2 = undefined;
          do {
            var lst2 = await env.RULES_KV.list({ prefix: 'pbic:' + days[dj] + ':', cursor: cur2, limit: 1000 });
            (lst2.keys || []).forEach(function (kk) {
              var md2 = kk.metadata || {};
              var c2 = (md2.c != null && md2.c !== '') ? md2.c : '(sem campanha)';
              if (!byCamp[c2]) byCamp[c2] = { sales: 0, revenue: 0, ic: 0 };
              byCamp[c2].ic = (byCamp[c2].ic || 0) + 1;
              if (md2.q) byCamp[c2].icq = (byCamp[c2].icq || 0) + 1;
            });
            cur2 = lst2.list_complete ? null : lst2.cursor;
          } while (cur2);
        }
        var _psOut = { byCamp: byCamp, days: days.length, at: Date.now() };
        try { await env.RULES_KV.put(_psKey, JSON.stringify(_psOut), { expirationTtl: _psTtl }); } catch (e) {}
        return jsonResp(_psOut);
      } catch (e) {
        return jsonResp({ byCamp: {}, err: 'pbsales: ' + String((e && e.message) || e) });
      }
    }
    /* WEB PUSH — inscrição do celular (POST = salva, DELETE = remove). Guarda a PushSubscription no KV. */
    if (path === '/subscribe') {
      if (request.method === 'POST') {
        var subB; try { subB = await request.json(); } catch (e) { return jsonResp({ ok:false, err:'bad json' }); }
        if (!subB || !subB.endpoint || !subB.keys) return jsonResp({ ok:false, err:'sem subscription' });
        var sid = bytesToB64u(await crypto.subtle.digest('SHA-256', wpStr(subB.endpoint)));
        try { await env.RULES_KV.put('pushsub:' + sid, JSON.stringify(subB), { expirationTtl: 180 * 86400 }); } catch (e) {}
        return jsonResp({ ok:true, id: sid.slice(0,8) });
      }
      if (request.method === 'DELETE') {
        var subD = null; try { subD = await request.json(); } catch (e) {}
        if (subD && subD.endpoint) { var did = bytesToB64u(await crypto.subtle.digest('SHA-256', wpStr(subD.endpoint))); try { await env.RULES_KV.delete('pushsub:' + did); } catch (e) {} }
        return jsonResp({ ok:true });
      }
      return jsonResp({ ok:true, info:'POST a PushSubscription p/ registrar; DELETE p/ remover' });
    }
    /* Dispara um push de TESTE p/ todos os celulares inscritos (verifica o push com o app fechado). */
    if (path === '/pushtest') {
      var pr = await pushAll(env, { title:'💰 Teste · Scalefy', body:'Push funcionando! Quando cair uma venda, chega assim.', url:'/' });
      return jsonResp(pr);
    }
    /* DIAGNÓSTICO do encaminhamento UTMify: diz se ESTE worker tem o código novo (codeVersion), se o token
       está no KV (utmify2_token) e, com ?post=1, faz um POST isTest na UTMify e devolve a resposta dela. */
    if (path === '/pbdiag') {
      var dtok = null; try { dtok = await env.RULES_KV.get('utmify2_token'); } catch (e) {}
      var utmifyTest = 'skip (use ?post=1)';
      if (dtok && _u.searchParams.get('post') === '1') {
        var dp = { orderId: 'PBDIAG-' + Date.now(), platform: 'JVZoo', paymentMethod: 'credit_card', status: 'paid', createdAt: '2026-10-12 12:00:00', approvedDate: '2026-10-12 12:00:00', refundedAt: null, customer: { name: 'PBDIAG', email: 'pbdiag@jvzoo.sale', phone: null, document: null, country: 'US' }, products: [{ id: 'x', name: 'PBDIAG', planId: null, planName: null, quantity: 1, priceInCents: 100 }], trackingParameters: { src: null, sck: null, utm_source: 'FB', utm_campaign: 'DIAG|999', utm_medium: 'CJ|999', utm_content: 'AD|999', utm_term: 'x' }, commission: { totalPriceInCents: 100, gatewayFeeInCents: 0, userCommissionInCents: 100, currency: 'USD' }, isTest: true };
        try { var dr = await fetch('https://api.utmify.com.br/api-credentials/orders', { method: 'POST', headers: { 'x-api-token': dtok, 'Content-Type': 'application/json' }, body: JSON.stringify(dp) }); utmifyTest = dr.status + ' ' + (await dr.text()); } catch (e) { utmifyTest = 'ERR ' + (e && e.message); }
      }
      return jsonResp({ codeVersion: 'fwd-v1', utmifyTokenInKV: !!dtok, tokenLen: dtok ? dtok.length : 0, utmifyTest: utmifyTest });
    }
    /* BREAKDOWN por AD e por PAÍS (Dash 2 detalha): ?camp=<id>&since=&until=. Usa metadata {ad,co}.
       So registros com ad/co (postback novo, ou backfill re-enviado com utm_content/country). Devolve { byAd, byCountry }. */
    if (path === '/pbbreak') {
      var bcamp = (_u.searchParams.get('camp') || '').trim();
      var bsince = _u.searchParams.get('since') || brDatePlus(0);
      var buntil = _u.searchParams.get('until') || bsince;
      var bdays = [];
      var b0 = Date.parse(bsince + 'T00:00:00Z'), b1 = Date.parse(buntil + 'T00:00:00Z');
      if (isFinite(b0) && isFinite(b1) && b1 >= b0 && (b1 - b0) <= 370 * 86400000) { for (var bt = b0; bt <= b1; bt += 86400000) bdays.push(new Date(bt).toISOString().slice(0, 10)); } else bdays = [bsince];
      var byAd = {}, byCountry = {};
      for (var bi = 0; bi < bdays.length; bi++) {
        var bcur = undefined;
        do {
          var blst = await env.RULES_KV.list({ prefix: 'pbsale:' + bdays[bi] + ':', cursor: bcur, limit: 1000 });
          (blst.keys || []).forEach(function (kk) {
            var m = kk.metadata || {};
            if (bcamp && String(m.c) !== String(bcamp)) return;
            var inc = m.r ? -1 : 1, rv = (parseFloat(m.a) || 0);
            if (m.ad) { if (!byAd[m.ad]) byAd[m.ad] = { sales: 0, revenue: 0 }; byAd[m.ad].sales += inc; byAd[m.ad].revenue += rv; }
            if (m.co) { if (!byCountry[m.co]) byCountry[m.co] = { sales: 0, revenue: 0 }; byCountry[m.co].sales += inc; byCountry[m.co].revenue += rv; }
          });
          bcur = blst.list_complete ? null : blst.cursor;
        } while (bcur);
      }
      return jsonResp({ byAd: byAd, byCountry: byCountry, days: bdays.length });
    }
    /* DIAGNÓSTICO: registros CRUS de venda de um dia (plataforma, saleId, hora BR, tipo, valor, utm). ?day=YYYY-MM-DD */
    if (path === '/pbraw') {
      var rday = /^\d{4}-\d{2}-\d{2}$/.test(_u.searchParams.get('day') || '') ? _u.searchParams.get('day') : brDatePlus(0);
      try {
        var recs = [], rcur = undefined, n = 0;
        do {
          var rl = await env.RULES_KV.list({ prefix: 'pbsale:' + rday + ':', cursor: rcur, limit: 1000 });
          for (var ri = 0; ri < (rl.keys || []).length && n < 300; ri++) {
            var kk = rl.keys[ri];
            var raw = null; try { raw = await env.RULES_KV.get(kk.name); } catch (e) {}
            var rec = {}; try { rec = raw ? JSON.parse(raw) : {}; } catch (e) {}
            var hhBR = rec.ts ? new Date(rec.ts - 3 * 3600000).toISOString().slice(11, 16) : '?';
            recs.push({ hora_BR: hhBR, plat: rec.plat || '?', type: rec.type || '?', valor: rec.amt, cur: rec.cur || '?', camp: rec.camp || '', ad: rec.ad || '', saleId: rec.sale || '', utm_campaign: rec.utmc || '', refund: !!rec.refund });
            n++;
          }
          rcur = rl.list_complete ? null : rl.cursor;
        } while (rcur && n < 300);
        recs.sort(function (a, b) { return (a.hora_BR < b.hora_BR) ? -1 : 1; });
        return jsonResp({ day: rday, total: recs.length, vendas: recs });
      } catch (e) {
        return jsonResp({ day: rday, total: 0, vendas: [], err: 'pbraw: ' + String((e && e.message) || e) });
      }
    }
    /* DEBUG: últimos payloads CRUS do WEBHOOK da HW (JSON POST em /pb). Serve p/ ver o formato real do evento
       "Entrou no checkout" (nome do evento, utm_campaign, id de sessão) e então travar a extração do IC. */
    if (path === '/pbhookraw') {
      var hrecs = [], hcur = undefined, hn = 0;
      do {
        var hl = await env.RULES_KV.list({ prefix: 'pbhookraw:', cursor: hcur, limit: 1000 });
        for (var hi = 0; hi < (hl.keys || []).length && hn < 50; hi++) {
          var hk = hl.keys[hi];
          var hv = null; try { hv = await env.RULES_KV.get(hk.name); } catch (e) {}
          var hj = null; try { hj = JSON.parse(hv); } catch (e) {}
          var hms = parseInt((hk.name.split(':')[1] || '0'));
          hrecs.push({ ts_BR: isFinite(hms) ? new Date(hms - 3 * 3600000).toISOString().slice(0, 19).replace('T', ' ') : '?', body: hj || hv });
          hn++;
        }
        hcur = hl.list_complete ? null : hl.cursor;
      } while (hcur && hn < 50);
      hrecs.sort(function (a, b) { return a.ts_BR < b.ts_BR ? 1 : -1; });
      return jsonResp({ total: hrecs.length, hooks: hrecs });
    }
    /* IC (clique no botão da VSL) direto da VTURB, por AD (utm_content). O Meta às vezes não marca IC;
       a VTurb marca o clique no botão. Soma `total_clicked` de TODOS os vídeos, agrupado por utm_content,
       e extrai o adId. Precisa do secret env.VTURB_TOKEN. Cacheia 10min no KV (rate limit da VTurb). */
    if (path === '/vturbic') {
      if (!env.VTURB_TOKEN) return jsonResp({ byAd: {}, err: 'sem VTURB_TOKEN' });
      var vsin = (_u.searchParams.get('since') || brDatePlus(0)) + ' 00:00:00';
      var vunt = (_u.searchParams.get('until') || brDatePlus(0)) + ' 23:59:59';
      /* players/list de um dia só volta VAZIO (bug da VTurb); por isso listamos os players num RANGE LARGO
         (45 dias antes do 'since') e depois contamos os cliques só do dia pedido (vsin/vunt) nos stats. */
      var _plStartMs = Date.parse(((_u.searchParams.get('since') || brDatePlus(0))) + 'T00:00:00Z') - 45 * 86400000;
      var vplSin = (isFinite(_plStartMs) ? new Date(_plStartMs).toISOString().slice(0, 10) : brDatePlus(-45)) + ' 00:00:00';
      var vck = 'vturbic:' + vsin + ':' + vunt;
      try { var cached = await env.RULES_KV.get(vck); if (cached) return jsonResp(JSON.parse(cached)); } catch (e) {}
      var VH = { 'X-Api-Token': env.VTURB_TOKEN, 'X-Api-Version': 'v1', 'Content-Type': 'application/json', 'Accept': 'application/json, text/plain, */*', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36' };
      var byAdV = {};
      var _dbg = _u.searchParams.get('debug') === '1';
      try {
        var plr = await fetch('https://analytics.vturb.net/players/list?start_date=' + encodeURIComponent(vplSin) + '&end_date=' + encodeURIComponent(vunt) + '&timezone=America/Sao_Paulo', { headers: VH });
        var _plrTxt = await plr.text();
        var players; try { players = JSON.parse(_plrTxt); } catch (e) { players = null; }
        if (_dbg || !Array.isArray(players)) {
          if (!Array.isArray(players)) return jsonResp({ byAd: {}, err: 'players/list nao-array', status: plr.status, body: String(_plrTxt).slice(0, 400) });
        }
        for (var pi = 0; pi < players.length; pi++) {
          var pl = players[pi];
          try {
            var sres = await fetch('https://analytics.vturb.net/traffic_origin/stats', { method: 'POST', headers: VH, body: JSON.stringify({ player_id: pl.id, start_date: vsin, end_date: vunt, timezone: 'America/Sao_Paulo', query_key: 'utm_content', video_duration: pl.duration, pitch_time: pl.pitch_time }) });
            var rowsV = await sres.json();
            if (!Array.isArray(rowsV)) continue;
            rowsV.forEach(function (rw) {
              var gf = String(rw.grouped_field || '');
              var aid = (gf.split('|').pop() || '').split('::')[0].trim();
              if (!/^\d{6,}$/.test(aid)) return;
              if (!byAdV[aid]) byAdV[aid] = { clicks: 0, conv: 0, usd: 0 };
              byAdV[aid].clicks += (parseInt(rw.total_clicked) || 0);
              byAdV[aid].conv += (parseInt(rw.total_conversions) || 0);
              byAdV[aid].usd += (parseFloat(rw.total_amount_usd) || 0) / 100; /* vem em centavos */
            });
          } catch (e) {}
        }
      } catch (e) { return jsonResp({ byAd: {}, err: 'vturb falhou: ' + String((e && e.message) || e) }); }
      var outV = { byAd: byAdV, players: (players || []).length };
      try { await env.RULES_KV.put(vck, JSON.stringify(outV), { expirationTtl: 600 }); } catch (e) {}
      return jsonResp(outV);
    }

    /* INTERRUPTOR LIVE/DRY do robo (KV `applyMode`). O dashboard le (GET) e liga/desliga (POST {mode}).
       Esta chave VENCE o env/wrangler no run(), entao sobrevive a deploy. GET tambem devolve o default do env. */
    if (path === '/applymode') {
      if (request.method === 'POST') {
        var mb = {}; try { mb = await request.json(); } catch (e) {}
        var mode = (mb && mb.mode === 'live') ? 'live' : 'dry';
        try { await env.RULES_KV.put('applyMode', mode); } catch (e) {}
        return jsonResp({ ok: true, mode: mode });
      }
      var cur = null; try { cur = await env.RULES_KV.get('applyMode'); } catch (e) {}
      var eff = (cur === 'live' || cur === 'dry') ? cur : (env.APPLY_MODE === 'live' ? 'live' : 'dry');
      return jsonResp({ mode: eff, kv: cur, envDefault: env.APPLY_MODE || 'dry' });
    }

    /* Estado COMPARTILHADO das regras aplicadas (todo mundo ve igual). Guardado no KV. */
    if (path === '/applied') {
      if (request.method === 'POST') {
        var body = {}; try { body = await request.json(); } catch (e) {}
        var map = {}; try { var s = await env.RULES_KV.get('applied'); if (s) map = JSON.parse(s); } catch (e) {}
        if (body && body.id) { map[body.id] = { sig: body.sig, action: body.action, t: Date.now(), day: brDatePlus(0) }; }
        try { await env.RULES_KV.put('applied', JSON.stringify(map)); } catch (e) {}
        return jsonResp({ ok: true });
      }
      var m = {}; try { var s2 = await env.RULES_KV.get('applied'); if (s2) m = JSON.parse(s2); } catch (e) {}
      return jsonResp(m);
    }

    /* CONFIG do LIMITE DE MADRUGADA. GLOBAL (KV madGlobal {v,en}) = vale p/ TODAS as campanhas ativas.
       OVERRIDES por campanha (KV madrugada {campId:{v,en,name}}): en:false EXCLUI a campanha (o "remover"
       do dash); v>0 usa esse valor no lugar do global. GET devolve {global, camps}. POST:
       {global:true, v, en} -> seta o global; {id, v, en, name} -> override; {id, remove:true} -> apaga override. */
    if (path === '/madrugada') {
      var mm = {}; try { var ms = await env.RULES_KV.get('madrugada'); if (ms) mm = JSON.parse(ms) || {}; } catch (e) {}
      var gg = {}; try { var gs2 = await env.RULES_KV.get('madGlobal'); if (gs2) gg = JSON.parse(gs2) || {}; } catch (e) {}
      var ob = {}; try { var obs = await env.RULES_KV.get('madOrigBud'); if (obs) ob = JSON.parse(obs) || {}; } catch (e) {}
      if (request.method === 'POST') {
        var mb = {}; try { mb = await request.json(); } catch (e) {}
        if (mb && mb.global) {
          var gv = parseFloat(mb.v) || 0;
          gg = { v: gv, en: (mb.en !== false && gv > 0) };
          try { await env.RULES_KV.put('madGlobal', JSON.stringify(gg)); } catch (e) {}
        } else if (mb && mb.origSet && mb.id) {
          /* dash guarda o orcamento ORIGINAL de uma vitalicia que ele limitou (1x — nao sobrescreve). */
          if (ob[mb.id] == null && parseInt(mb.orig) > 0) { ob[mb.id] = parseInt(mb.orig); try { await env.RULES_KV.put('madOrigBud', JSON.stringify(ob)); } catch (e) {} }
        } else if (mb && mb.origClear && mb.id) {
          delete ob[mb.id]; try { await env.RULES_KV.put('madOrigBud', JSON.stringify(ob)); } catch (e) {}
        } else if (mb && mb.id) {
          if (mb.remove) { delete mm[mb.id]; }
          else {
            var vv = parseFloat(mb.v) || 0;
            /* en:false (sem v) = EXCLUIR a campanha do global; v>0 = valor proprio. */
            mm[mb.id] = { v: vv, en: (mb.en !== false && vv > 0), name: mb.name || (mm[mb.id] && mm[mb.id].name) || '' };
          }
          try { await env.RULES_KV.put('madrugada', JSON.stringify(mm)); } catch (e) {}
        }
        return jsonResp({ ok: true, global: gg, camps: mm, origBud: ob });
      }
      return jsonResp({ global: gg, camps: mm, origBud: ob });
    }

    /* Historico append-only COMPARTILHADO (lista RICA acumulada). Tem entradas do robo
       (source:'robo', so em APPLY_MODE=live) e MANUAIS (source:'manual') vindas do dashboard. */
    if (path === '/history') {
      if (request.method === 'POST') {
        /* Grava uma entrada MANUAL enviada pelo dashboard (todos os dispositivos veem). */
        var hb = {}; try { hb = await request.json(); } catch (e) {}
        if (!hb || !hb.id) return jsonResp({ ok: false, err: 'sem id' });
        var hlog = []; try { var hpost = await env.RULES_KV.get('histLog'); if (hpost) { var phPost = JSON.parse(hpost); if (Array.isArray(phPost)) hlog = phPost; } } catch (e) {}
        /* Entrada normalizada: preserva campos ricos do cliente, mas FORCA source:'manual'. */
        var entry = {
          id: hb.id, name: hb.name || ('#' + hb.id),
          t: (typeof hb.t === 'number' && hb.t > 0) ? hb.t : Date.now(),
          day: hb.day || brDatePlus(0),
          sig: hb.sig || '', action: hb.action || '',
          roas: hb.roas, sales: hb.sales, spend: hb.spend,
          dailyOld: (typeof hb.dailyOld === 'number') ? hb.dailyOld : null,
          dailyNew: (typeof hb.dailyNew === 'number') ? hb.dailyNew : null,
          endOld: hb.endOld || null, endNew: hb.endNew || null,
          source: 'manual'
        };
        /* Dedup defensivo contra reenvio: mesmo id+t+sig ja existe? Nao duplica. */
        var dup = false;
        for (var di = 0; di < hlog.length; di++) {
          var he = hlog[di];
          if (he && String(he.id) === String(entry.id) && he.t === entry.t && (he.sig || '') === entry.sig) { dup = true; break; }
        }
        if (!dup) { hlog.unshift(entry); if (hlog.length > 500) hlog = hlog.slice(0, 500); try { await env.RULES_KV.put('histLog', JSON.stringify(hlog)); } catch (e) {} }
        return jsonResp({ ok: true });
      }
      var hist = []; try { var hs = await env.RULES_KV.get('histLog'); if (hs) { var ph2 = JSON.parse(hs); if (Array.isArray(ph2)) hist = ph2; } } catch (e) {}
      return jsonResp(hist);
    }

    if (path === '/run') {
      /* /run?sched=HHMM (ex.: 0300, 1030, 2330) dispara o reset daquele slot AGORA, ignorando horario+guard (teste).
         /run?madnow=1 FORÇA a madrugada rodar AGORA (ignora a janela 23:30-07:00) p/ testar na hora. */
      var _slot = (_u.searchParams.get('sched') || '').replace(/[^0-9]/g, '');
      var _madnow = _u.searchParams.get('madnow') === '1';
      var r = await run(env, (_slot || _madnow) ? { forceSched: _slot || null, madForce: _madnow } : null);
      return jsonResp(r);
    }

    var last = null; try { last = await env.RULES_KV.get('lastRun'); } catch (e) {}
    return new Response(last || '{"info":"sem execucao ainda. Acesse /run para rodar agora."}', { headers: Object.assign({ 'content-type': 'application/json' }, CORS) });
  }
};
