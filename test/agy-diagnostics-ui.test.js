import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { renderDashboardHtml } from '../src/dashboard.js';
import { handleAgyRoute } from '../src/agy-accounts.js';
import { Readable } from 'node:stream';

test('AGY pool controls render and invoke real actions without undefined helpers', () => {
 const html=renderDashboardHtml();
 const code=html.slice(html.indexOf('function renderAgyAccounts('),html.indexOf('// The routing table',html.indexOf('function renderAgyAccounts(')));
 const node=()=>({textContent:'',children:[],appendChild(n){this.children.push(n);},addEventListener(){}});
 const box=node(),buttons=[];
 const ctx={document:{getElementById:id=>id==='listAgy'?box:node(),createElement:node},agyRenaming:false,agyCheckPending:null,agyAvailable:a=>!!a.enabled,agyCheckAccounts:()=>{},attachListDropTarget(){},t:()=>'',agyT:(pl)=>pl,agyIconButton:(label,title,fn)=>{buttons.push({label,fn});return node();},agyAction:(path,body)=>({path,body}),renderAgyCard:()=>node()};
 vm.runInNewContext(code,ctx);
 ctx.renderAgyAccounts([{id:'a'}]);
 assert.equal(buttons.length,1);
 assert.equal(buttons[0].fn(),undefined); // handler dispatches without returning payload
 assert.equal(box.children.length,3);
});

test('admin diagnostics API exposes history and controlled busy/unknown responses',async()=>{
 const dispatch=async(path,body,checks)=>{
  const req=Readable.from(body===undefined?[]:[Buffer.from(JSON.stringify(body))]);
  req.method=body===undefined?'GET':'POST';
  let status,payload;
  const res={writeHead:s=>{status=s;},end:s=>{payload=JSON.parse(s);}};
  await handleAgyRoute(req,res,{normApiPath:path,store:{history:()=>({batches:[],changes:[]}),snapshot:id=>id==='exists'?{}:null},checks});
  return {status,payload};
 };
 assert.equal((await dispatch('/api/agy/history')).status,200);
 assert.equal((await dispatch('/api/agy/accounts/check',{id:'missing'},{})).status,404);
 const busy=await dispatch('/api/agy/accounts/check',{id:'exists'},{run:async opts=>{assert.equal(opts.force,true);return {busy:true};}});
 assert.equal(busy.status,409); assert.equal(busy.payload.ok,false);

 const restrictedReq=Readable.from([Buffer.from(JSON.stringify({id:'exists'}))]);
 restrictedReq.method='POST';
 let restrictedStatus,restrictedPayload;
 await handleAgyRoute(restrictedReq,{writeHead:s=>{restrictedStatus=s;},end:s=>{restrictedPayload=JSON.parse(s);}},{
  normApiPath:'/api/agy/accounts/check',
  store:{
   snapshot:id=>id==='exists'?{}:null,
   list:()=>[{id:'exists',diagnostics:{status:'subscription_required',routingStatus:'subscription_required'}}],
  },
  checks:{run:async()=>({busy:false,checked:1,discarded:0,failed:0,restricted:1})},
 });
 assert.equal(restrictedStatus,200);
 assert.equal(restrictedPayload.ok,true);
 assert.equal(restrictedPayload.restricted,1);
 assert.equal(restrictedPayload.diagnosticsStatus,'subscription_required');

 const testReq=Readable.from([Buffer.from(JSON.stringify({id:'exists'}))]);
 testReq.method='POST';
 let testStatus,testPayload;
 await handleAgyRoute(testReq,{writeHead:s=>{testStatus=s;},end:s=>{testPayload=JSON.parse(s);}},{
  normApiPath:'/api/agy/accounts/test',
  store:{list:()=>[{id:'exists'}],recordEvent(){}},
  testAccount:async()=>({
   ok:false,
   error:'Terms violation',
   ms:42,
   restriction:'tos_violation',
   appealUrl:'https://support.google.com/accounts/contact/suspended',
   validationUrl:'https://evil.example/phish',
  }),
 });
 assert.equal(testStatus,200);
 assert.deepEqual(testPayload,{
  ok:false,
  error:'Terms violation',
  ms:42,
  restriction:'tos_violation',
  appealUrl:'https://support.google.com/accounts/contact/suspended',
 });
});

function checkController(response) {
 const html=renderDashboardHtml();
 const source=html.slice(html.indexOf('function agyCheckAccounts('),html.indexOf('function agyReorder('));
 const requests=[],renders=[],notices=[];
 let refreshed=0;
 const ctx=vm.createContext({
  agyCheckPending:null,agyCheckExpanded:{},agyData:{accounts:[{id:'a'},{id:'b'}]},
  agyT:pl=>pl, note:(...args)=>notices.push(args),
  renderAgyAccounts:()=>renders.push(ctx.agyCheckPending ? {...ctx.agyCheckPending} : null),
  apiCall:(...args)=>{requests.push(args);return response;},
  loadAgyAccounts:async()=>{refreshed++;},
 });
 vm.runInContext(source,ctx);
 return {ctx,requests,renders,notices,refreshed:()=>refreshed};
}

test('manual check immediately shows pending state, suppresses duplicate clicks, expands result and confirms completion',async()=>{
 let resolve;
 const f=checkController(new Promise(r=>{resolve=r;}));
 const pending=f.ctx.agyCheckAccounts({id:'a'});
 assert.equal(f.ctx.agyCheckPending.id,'a');
 assert.equal(f.ctx.agyCheckExpanded.a,true);
 assert.equal(f.renders.length,1);
 await f.ctx.agyCheckAccounts({id:'b'});
 assert.equal(f.requests.length,1);
 assert.equal(f.requests[0][0],'/agent-lb/api/agy/accounts/check');
 assert.equal(f.requests[0][1],'POST');
 assert.equal(f.requests[0][2].id,'a');
 resolve({ok:true,checked:1,failed:0}); await pending;
 assert.equal(f.ctx.agyCheckPending,null);
 assert.equal(f.notices[0][0],'ok');
 assert.match(f.notices[0][1],/Sprawdzenie zakończone/);
 assert.equal(f.refreshed(),1);
});

test('pool check opens all results and clears progress after server busy, failed probes or network failure',async()=>{
 for (const reply of [{ok:false,busy:true}, {ok:true,checked:2,failed:1}, {ok:true,checked:2,failed:0,restricted:1}, new Error('network'), null]) {
  const f=checkController(reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply));
  const pending=f.ctx.agyCheckAccounts(null);
  assert.equal(f.ctx.agyCheckExpanded.a,true);
  assert.equal(f.ctx.agyCheckExpanded.b,true);
  assert.equal(f.ctx.agyCheckPending.id,null);
  await pending;
  assert.equal(f.ctx.agyCheckPending,null);
  assert.equal(f.refreshed(),1);
  if (reply!==null) assert.equal(f.notices[0][0],'error');
  else assert.equal(f.notices.length,0,'auth failure must not show success');
 }
 const restrictedSingle=checkController(Promise.resolve({ok:true,checked:1,failed:0,restricted:1,diagnosticsStatus:'subscription_required'}));
 await restrictedSingle.ctx.agyCheckAccounts({id:'a'});
 assert.equal(restrictedSingle.notices[0][0],'error');
 assert.match(restrictedSingle.notices[0][1],/Wymagana subskrypcja/);
});

test('account card keeps progress visible through re-render and exposes single unified test button',()=>{
 const html=renderDashboardHtml();
 const source=html.slice(html.indexOf('function agyAccountStatus('),html.indexOf('function renderAgyAccounts('));
 const controls=[];
 const el=(tag,className,textContent)=>({tag,className,textContent,children:[],dataset:{},style:{},attrs:{},listeners:{},setAttribute(k,v){this.attrs[k]=String(v);},getAttribute(k){return this.attrs[k];},appendChild(n){this.children.push(n);},addEventListener(ev,fn){this.listeners[ev]=fn;}});
 let tested;
 const ctx=vm.createContext({el,currentLang:'pl',accountDetails:{open(){}},bindAccountDetailsCard(){},t:k=>k,agyT:pl=>pl,agyData:{events:[],queue:[]},agyTests:{},agyCheckPending:{id:'a'},agyCheckExpanded:{a:true},attachCardDragListeners(){},agyIconButton:(label,title,action)=>{const b=el('button','',label);b.title=title;b.action=action;controls.push(b);return b;},agyTestAccount:a=>{tested=a.id;},agyUsageBlock:()=>el('div'),fmtNum:String});
 vm.runInContext(source,ctx);
 const account={id:'a',email:'a@example.com',enabled:true,modelCatalog:{models:['gemini-flash-low'],stale:false},diagnostics:{status:'available',checkedAt:100,telemetry:{}}};
 const card=ctx.renderAgyCard(account,0,['a']);
 const more=card.children.find(n=>n.tag==='details'&&n.className==='agy-details');
 assert.equal(more.children[0].textContent,'Szczegóły');
 const modelBox=more.children.find(n=>n.className==='agy-model-catalog');
 assert.equal(modelBox.tag,'details');
 assert.equal(modelBox.children[0].textContent,'Modele do wysyłania zapytań (1)');
 assert.equal(modelBox.children[2].textContent,'gemini-flash-low');
 assert.equal(card.children.filter(n=>n.tag==='details').length,1);
 assert.ok(card.children.some(n=>n.textContent==='Sprawdzanie dostępu, planu i limitów…'));
 assert.equal(card.children.find(n=>n.tag==='details').open,true);
 const actions=card.children.find(n=>n.className==='card-header').children[1].children;
 const check=actions.find(n=>n.getAttribute('data-agy-check-account')==='a');
 assert.ok(check);
 assert.equal(check.disabled,true);assert.equal(check.textContent,'Sprawdzanie…');assert.equal(check.getAttribute('aria-busy'),'true');
 assert.ok(!controls.some(n=>n.title==='Sprawdź dostęp, plan i limity'));
 assert.ok(!controls.some(n=>n.title==='Odśwież subskrypcję Google'));
 const badges=card.children.find(n=>n.className==='card-header').children[0].children;
 assert.ok(!badges.some(n=>n.textContent==='SPRAWNE'));
 assert.ok(badges.some(n=>n.textContent==='Niezweryfikowane'));
 ctx.agyCheckPending=null;ctx.agyTests={a:{running:true}};
 const runningCard=ctx.renderAgyCard(account,0,['a']);
 assert.ok(runningCard.children.some(n=>n.textContent==='Sprawdzanie dostępu, subskrypcji i testowanie konta…'));
 const runningBtn=runningCard.children.find(n=>n.className==='card-header').children[1].children.find(n=>n.getAttribute('data-agy-check-account')==='a');
 assert.equal(runningBtn.disabled,true);assert.equal(runningBtn.textContent,'agyTestRunning');assert.equal(runningBtn.getAttribute('aria-busy'),'true');
 ctx.agyTests={};controls.length=0;
 const idleCard=ctx.renderAgyCard(account,0,['a']);
 const idle=idleCard.children.find(n=>n.className==='card-header').children[1].children.find(n=>n.getAttribute('data-agy-check-account')==='a');
 assert.equal(idle.disabled,false);assert.equal(idle.textContent,'agyTest');assert.equal(idle.getAttribute('aria-busy'),'false');
 idle.listeners.click({stopPropagation(){}});assert.equal(tested,'a');
});

test('AGY next-account hint follows pin, then soonest reset and skips unusable accounts', () => {
 const html=renderDashboardHtml();
 const a=html.indexOf('function agyNextAccount(');
 const code=html.slice(a,html.indexOf('// The routing table',a));
 const ctx={agyAvailable:x=>!!x.enabled&&!x.bad,agyQuotaItems:x=>x.items||[],agyBlocks:x=>x.blocks||[]};
 vm.runInNewContext(code,ctx);
 const acc=[{id:'a',enabled:true,usage:{models:[{resetAt:300}]}},{id:'b',enabled:true,usage:{models:[{resetAt:100}]}},{id:'c',enabled:true,bad:true}];
 assert.equal(ctx.agyNextAccount(acc),'b');
 assert.equal(ctx.agyNextAccount([{...acc[0],pinned:true},acc[1]]),'a');
 assert.equal(ctx.agyNextAccount([acc[2]]),null);
 assert.equal(ctx.agyNextAccount([{...acc[1],blocks:['m']},acc[0]]),'a'); // model-blocked account is skipped
 assert.equal(ctx.agyNextAccount([{...acc[1],blocks:['m']}]),'b'); // ...unless nothing else is left
 // A pinned account whose model catalog is empty is skipped by proxy routing in favor of a ready account.
 const emptyPinned = { ...acc[0], pinned: true, modelCatalog: { models: [], available: false, error: 'Please sign in' } };
 const readySecond = { ...acc[1], modelCatalog: { models: ['gemini-4-hydrogen-high'], available: true, error: null } };
 assert.equal(ctx.agyNextAccount([emptyPinned, readySecond]), 'b');
 assert.equal(ctx.agyNextAccount([emptyPinned]), null);
});

test('transient health cooldown is a self-clearing cooldown, not a needs-review error', () => {
 const html=renderDashboardHtml();
 const a=html.indexOf('function agyAccountStatus('), b=html.indexOf('function renderAgyCard(',a);
 const ctx={agyDiagnosticRestricted:()=>false};
 vm.runInNewContext(html.slice(a,b),ctx);
 const now=1000, base={enabled:true};
 assert.equal(ctx.agyAccountStatus({...base,health:{reason:'transport',until:now+5,requiresReview:false}},[],null,now),'cooldown');
 assert.equal(ctx.agyAccountStatus({...base,health:{reason:'access_denied',until:null,requiresReview:true}},[],null,now),'error');
});

test('focused AGY quotas show current families without borrowing legacy or account-wide limits', () => {
 const html=renderDashboardHtml();
 const ctx={agyT:pl=>pl,Date};
 vm.runInNewContext(html.slice(html.indexOf('function agyBlocks('),html.indexOf('function agyQuotaRow(')),ctx);
 const future=Date.now()+3600000;
 const account={modelCatalog:{available:true,stale:false,models:['gemini-3.8-flash-high','gemini-4-carbon-low']},diagnostics:{telemetry:{models:{observedAt:Date.now(),data:[
  {id:'gemini-2.5-flash',remainingFraction:1,resetAt:future},
  {id:'gemini-3.8-flash-tiered',remainingFraction:0.1,resetAt:future}
 ]},quotaSummary:{observedAt:Date.now(),data:[{id:'3p-5h',remainingFraction:1,resetAt:future}]}}},modelQuotas:{'gemini-3.8-flash-high':future}};
 const groups=ctx.agyFocusedQuotas(account);
 assert.deepEqual(Array.from(groups,g=>g.label),['Gemini 3.8 Flash','Gemini 4 Argon','Gemini 4 Carbon','Claude Sonnet','Claude Opus']);
 assert.equal(groups[0].readings[0].remaining,0.1);
 assert.equal(groups[0].blocks[0].label,'High');
 assert.equal(groups[1].supported,false);
 assert.equal(groups[1].readings.length,0);
 assert.equal(groups[2].supported,true);
 assert.equal(groups[2].readings.length,0,'catalog access and account-wide quota must not invent a model percentage');
 assert.equal(ctx.agyFocusedQuotas({})[0].supported,null);
});

test('Claude quotas use Google readings, preserve versions, and do not infer access from the Gemini-only catalog',()=>{
 const html=renderDashboardHtml(),ctx={agyT:pl=>pl,Date};
 vm.runInNewContext(html.slice(html.indexOf('function agyBlocks('),html.indexOf('function agyQuotaRow(')),ctx);
 const at=Date.now(),resetAt=at+3600000;
 const groups=ctx.agyFocusedQuotas({modelCatalog:{available:true,models:['gemini-3.8-flash-high']},diagnostics:{telemetry:{models:{observedAt:at,data:[
  {id:'claude-sonnet-5-5-high',displayName:'Claude Sonnet 5.5 (High)',remainingFraction:0.8,resetAt},
  {id:'claude-sonnet-5-5-low',displayName:'Claude Sonnet 5.5 (Low)',remainingFraction:0.8,resetAt},
  {id:'claude-sonnet-4-6',displayName:'Claude Sonnet 4.6 (Thinking)',remainingFraction:0,resetAt},
  {id:'claude-opus-5-5-high',displayName:'Claude Opus 5.5 (High)',remainingFraction:0.4,resetAt:resetAt+1}
 ]}}}});
 assert.equal(groups[3].supported,null);
 assert.equal(groups[3].readings.length,2,'equal variant readings are compact, different versions stay separate');
 assert.match(groups[3].readings.find(m=>m.remaining===0.8).label,/5\.5/);
 assert.equal(groups[3].readings.find(m=>m.remaining===0).resetAt,resetAt);
 assert.equal(groups[4].readings[0].remaining,0.4);
 assert.equal(groups[4].readings[0].resetAt,resetAt+1);
});

test('focused AGY quotas preserve different variant readings and ignore expired blocks',()=>{
 const html=renderDashboardHtml(),ctx={agyT:pl=>pl,Date};
 vm.runInNewContext(html.slice(html.indexOf('function agyBlocks('),html.indexOf('function agyQuotaRow(')),ctx);
 const at=Date.now(),future=at+3600000;
 const groups=ctx.agyFocusedQuotas({usage:{updatedAt:at,models:[{label:'gemini-4-carbon-high',remaining:0.8,resetAt:future}]},diagnostics:{telemetry:{models:{observedAt:at-1,data:[{id:'gemini-4-carbon-high',remainingFraction:0.5,resetAt:future},{id:'gemini-4-carbon-low',remainingFraction:0,resetAt:future+1}]}}},modelQuotas:{'gemini-4-carbon-low':at-1}});
 assert.equal(groups[2].readings.length,2);
 assert.equal(groups[2].readings.find(r=>r.variant==='High').remaining,0.8);
 assert.equal(groups[2].readings.find(r=>r.variant==='Low').remaining,0);
 assert.equal(groups[2].blocks.length,0);
});

test('AGY quotas are shown per group (Gemini, Claude+GPT) with weekly and five-hour windows',()=>{
 const html=renderDashboardHtml(),ctx={agyT:pl=>pl,Date};
 vm.runInNewContext(html.slice(html.indexOf('function agyQuotaGroups('),html.indexOf('function agyQuotaRow(')),ctx);
 const at=Date.now(),h=3600000;
 const groups=ctx.agyQuotaGroups({diagnostics:{telemetry:{quotaSummary:{observedAt:at,data:[
  {id:'g-weekly',groupName:'Gemini models',remainingFraction:0.07,resetAt:at+50*h},
  {id:'g-5h',groupName:'Gemini models',remainingFraction:0.82,resetAt:at+3*h},
  {id:'3p-weekly',remainingFraction:0.94,resetAt:at+160*h},
  {id:'3p-5h',remainingFraction:0.97,resetAt:at+3*h}
 ]}}}});
 assert.deepEqual(Array.from(groups,g=>g.label),['Gemini','Claude i GPT']);
 assert.deepEqual(Array.from(groups[0].readings,r=>r.remaining),[0.07,0.82]);
 assert.deepEqual(Array.from(groups[1].readings,r=>r.remaining),[0.94,0.97]);
 assert.equal(ctx.agyQuotaGroups({}),null);
});

test('AGY quotaGroups falls back to telemetry.models for missing Gemini/Claude groups and excludes legacy when modern exists',()=>{
 const html=renderDashboardHtml();
 const makeEl=(tag,className,textContent)=>({tag,className,textContent,children:[],dataset:{},style:{},attrs:{},setAttribute(k,v){this.attrs[k]=String(v);},getAttribute(k){return this.attrs[k];},appendChild(n){this.children.push(n);return n;},addEventListener(){}});
 const ctx={el:makeEl,agyT:pl=>pl,agyDiagnosticRestricted:()=>false,agyLeft:ms=>Math.round(ms/60000)+'m',fmtIn:s=>Math.floor(s/3600)+':00',fmtClock:()=>'czw. 08:18',Date};
 vm.runInNewContext(html.slice(html.indexOf('function agyQuotaGroups('),html.indexOf('function agyEl(')),ctx);
 const now=Date.now(),h=3600000;

 // 1. quotaSummary has only 3P buckets + telemetry.models has modern Gemini at 3% remaining (97% used) and legacy 2.5 at 100%
 const partial={enabled:true,diagnostics:{telemetry:{
  quotaSummary:{observedAt:now,data:[
   {id:'3p-weekly',remainingFraction:1,resetAt:now+100*h},
   {id:'3p-5h',remainingFraction:1,resetAt:now+100*h}
  ]},
  models:{observedAt:now,data:[
   {id:'gemini-2.5-flash',remainingFraction:0,resetAt:now+2*h},
   {id:'gemini-3.1-pro',remainingFraction:0.01,resetAt:now+2*h},
   {id:'gemini-4-neon-high',remainingFraction:0.03,resetAt:now+50*h},
   {id:'gemini-3.8-flash-tiered',remainingFraction:0.5,resetAt:now+3*h}
  ]}
 }}};
 const groups=ctx.agyQuotaGroups(partial);
 assert.equal(groups.length,2);
 assert.equal(groups[0].id,'gemini');
 assert.equal(groups[0].readings.length,1);
 assert.equal(groups[0].readings[0].remaining,0.03);
 assert.equal(groups[1].id,'claude');
 assert.equal(groups[1].readings.length,2);

 // Compact usage block: Gemini shows 1 bar at 97% used (.bad), identical 3P windows collapse into 1 Claude/GPT bar at 0%
 const usage=ctx.agyUsageBlock(partial);
 assert.equal(usage.children.length,2);
 const gemRow=usage.children[0];
 assert.equal(gemRow.children[0].textContent,'Gemini');
 assert.equal(gemRow.children[1].getAttribute('role'),'progressbar');
 assert.equal(gemRow.children[1].getAttribute('aria-valuenow'),'97');
 assert.equal(gemRow.children[1].children[0].className,'bad');
 assert.equal(gemRow.children[1].children[0].style.width,'97%');
 assert.match(gemRow.children[2].textContent,/^97% · /);
 assert.equal(gemRow.title,'97% zużyte · 3% pozostało');
 const claudeRow=usage.children[1];
 assert.equal(claudeRow.children[0].textContent,'Claude/GPT');
 assert.match(claudeRow.children[2].textContent,/^0%/);

 // 2. Fallback to legacy Gemini when ONLY legacy models exist
 const legacyOnly=ctx.agyQuotaGroups({diagnostics:{telemetry:{models:{observedAt:now,data:[
  {id:'gemini-2.5-flash',remainingFraction:0.25,resetAt:now+4*h},
  {id:'gemini-3.1-pro',remainingFraction:0.6,resetAt:now+4*h}
 ]}}}});
 assert.equal(legacyOnly.length,1);
 assert.equal(legacyOnly[0].id,'gemini');
 assert.equal(legacyOnly[0].readings[0].remaining,0.25);

 // 3. Tie-breakers: equal remaining -> earliest future resetAt > now -> newest at
 const tied=ctx.agyQuotaGroups({usage:{updatedAt:now,models:[
  {label:'gemini-4-neon-a',remaining:0.2,resetAt:now+10*h},
  {label:'gemini-4-neon-b',remaining:0.2,resetAt:now+2*h}
 ]}});
 assert.equal(tied[0].readings[0].resetAt,now+2*h);

 const tiedAt=ctx.agyQuotaGroups({
  diagnostics:{telemetry:{models:{observedAt:now-1000,data:[{id:'claude-sonnet-4-5',remainingFraction:0.4,resetAt:now+20*h}]}}},
  usage:{updatedAt:now,models:[{label:'claude-sonnet-4-5',remaining:0.8,resetAt:now+20*h}]}
 });
 assert.equal(tiedAt[0].id,'claude');
 assert.equal(tiedAt[0].readings[0].remaining,0.8);

 // 4. Disabled and no-measurement states
 assert.equal(ctx.agyUsageBlock({enabled:false}).children[0].textContent,'Konto wyłączone');
 assert.equal(ctx.agyUsageBlock({enabled:true}).children[0].textContent,'Brak pomiaru limitów');

 // 5. Space-separated legacy Gemini excluded when modern exists; gemini-* never leaks into Claude/3P fallback; tooltip sums to 100%
 const edgeGroups=ctx.agyQuotaGroups({diagnostics:{telemetry:{models:{observedAt:now,data:[
  {id:'Gemini 2.5 Pro',remainingFraction:0,resetAt:now+h},
  {id:'gemini-oss-preview',remainingFraction:0.335,resetAt:now+2*h}
 ]}}}});
 assert.equal(edgeGroups.length,1);
 assert.equal(edgeGroups[0].id,'gemini');
 const edgeRow=ctx.agyQuotaRow({label:'Gemini',remaining:0.335,resetAt:null});
 assert.equal(edgeRow.title,'67% zużyte · 33% pozostało');
 const explicitRow=ctx.agyQuotaRow({groupName:'Gemini',label:'Weekly Limit Remaining',remaining:0.25,resetAt:null,explicitUsed:true});
 assert.equal(explicitRow.children[0].textContent,'Gemini · Limit tygodniowy');
 assert.equal(explicitRow.children[2].textContent,'75% zużyte');
});

test('non-restricted AGY error status renders failure reason banner inside card-body',()=>{
 const html=renderDashboardHtml();
 const source=html.slice(html.indexOf('function agyAccountStatus('),html.indexOf('function renderAgyAccounts('));
 const el=(tag,className,textContent)=>({tag,className,textContent,children:[],dataset:{},style:{},setAttribute(){},appendChild(n){this.children.push(n);return n;},addEventListener(){}});
 const ctx=vm.createContext({el,currentLang:'pl',accountDetails:{open(){}},bindAccountDetailsCard(){},t:k=>k,agyT:pl=>pl,agyData:{events:[],queue:[]},agyTests:{a:{ok:false,at:Date.now(),text:'Test nieudany: HTTP 502'}},agyCheckPending:null,agyCheckExpanded:{},attachCardDragListeners(){},agyIconButton:()=>el('button'),agyCheckAccounts(){},agyUsageBlock:()=>el('div','agy-usage'),fmtNum:String});
 vm.runInContext(source,ctx);
 const card=ctx.renderAgyCard({id:'a',email:'a@example.com',enabled:true},0,['a']);
 const badges=card.children.find(n=>n.className==='card-header').children[0].children;
 assert.ok(badges.some(n=>n.textContent==='Błąd'));
 const body=card.children.find(n=>n.className==='card-body');
 const errBox=body.children.find(n=>n.className&&n.className.includes('card-error-box is-bad'));
 assert.ok(errBox,'expected .card-error-box.is-bad for non-restricted error status');
 assert.match(errBox.children[0].textContent,/HTTP 502/);
});

test('manual check treats HTTP 409 status as busy conflict even without busy flag',async()=>{
 const f=checkController(Promise.resolve({ok:false,status:409,error:'AGY check already running'}));
 await f.ctx.agyCheckAccounts({id:'a'});
 assert.equal(f.ctx.agyCheckPending,null);
 assert.equal(f.notices.length,1);
 assert.equal(f.notices[0][0],'error');
 assert.match(f.notices[0][1],/Inne sprawdzenie już trwa/);
 assert.equal(f.refreshed(),1);
});

test('AGY card renders Google AI credits in card-meta with tooltip and omits when empty or absent',()=>{
 const html=renderDashboardHtml();
 const source=html.slice(html.indexOf('function agyAccountStatus('),html.indexOf('function renderAgyAccounts('));
 const el=(tag,className,textContent)=>({tag,className,textContent,children:[],dataset:{},style:{},setAttribute(){},appendChild(n){this.children.push(n);return n;},addEventListener(){}});
 const textOf=(n)=>typeof n.textContent==='string'?n.textContent:n.children.map(textOf).join('');
 const icons=[];
 const makeCtx=(lang)=>vm.createContext({
  el,
  currentLang:lang,
  document:{createTextNode:(text)=>({tag:'#text',textContent:String(text),children:[]})},
  svgIcon:(name,cls)=>{const s=el('svg','ico '+cls);s.iconName=name;s.iconCls=cls;icons.push({name,cls});return s;},
  accountDetails:{open(){}},
  bindAccountDetailsCard(){},
  t:(k)=>k,
  agyT:(pl,en)=>lang==='pl'?pl:en,
  agyData:{events:[],queue:[]},
  agyTests:{},
  agyCheckPending:null,
  agyCheckExpanded:{},
  attachCardDragListeners(){},
  agyIconButton:()=>el('button'),
  agyCheckAccounts(){},
  agyUsageBlock:()=>el('div','agy-usage'),
  fmtNum:String,
  fmtAgo:()=>'1m'
 });

 const plCtx=makeCtx('pl');
 vm.runInContext(source,plCtx);
 const ultraAccount={
  id:'ultra-1',
  email:'ultra@example.com',
  enabled:true,
  diagnostics:{
   status:'available',
   checkedAt:100,
   telemetry:{
    plan:{
     stale:false,
     data:{
      label:'ultra',
      credits:[{type:'GOOGLE_ONE_AI',amount:'25000',minimum:'50'}]
     }
    }
   }
  }
 };
 const plCard=plCtx.renderAgyCard(ultraAccount,0,['ultra-1']);
 const plMeta=plCard.children.find(n=>n.className==='card-meta');
 assert.equal(plMeta.children.length,2,'expected credits item and stats item in .card-meta');
 assert.match(textOf(plMeta.children[0]),/^Kredyty AI: 25[\s\u00a0,]?000$/);
 assert.equal(plMeta.children[0].title,'GOOGLE_ONE_AI: 25000 (min 50)');
 assert.equal(plMeta.children[0].children[0].iconName,'credit-card');
 assert.equal(plMeta.children[0].children[0].iconCls,'ico-sm');

 const enCtx=makeCtx('en');
 vm.runInContext(source,enCtx);
 ultraAccount.diagnostics.telemetry.plan.stale=true;
 const enCard=enCtx.renderAgyCard(ultraAccount,0,['ultra-1']);
 const enMeta=enCard.children.find(n=>n.className==='card-meta');
 assert.match(textOf(enMeta.children[0]),/^AI Credits: 25[\s\u00a0,]?000 · stale$/);

 // Decimal preservation without trailing zeros + multiple entries
 const multiFormatted=enCtx.agyFormatCredits({
  diagnostics:{telemetry:{plan:{data:{credits:[
   {type:'GOOGLE_ONE_AI',amount:'2.50',minimum:null},
   {type:'GOOGLE_ONE_PRO_BONUS',amount:'100.00',minimum:'10'}
  ]}}}}
 });
 assert.equal(multiFormatted.text,'AI: 2.5 · PRO BONUS: 100');
 assert.equal(multiFormatted.title,'GOOGLE_ONE_AI: 2.50 · GOOGLE_ONE_PRO_BONUS: 100.00 (min 10)');

 // Empty or absent credits render nothing
 const emptyCard=plCtx.renderAgyCard({
  id:'free-1',
  email:'free@example.com',
  enabled:true,
  diagnostics:{status:'available',checkedAt:100,telemetry:{plan:{data:{label:'free',credits:[]}}}}
 },0,['free-1']);
 const emptyMeta=emptyCard.children.find(n=>n.className==='card-meta');
 assert.equal(emptyMeta.children.length,1);
 assert.doesNotMatch(textOf(emptyMeta),/Kredyty AI|AI Credits/);
 assert.equal(plCtx.agyFormatCredits({id:'none'}),null);
});

test('auth_invalid and auth_required AGY cards render relogin CTA that starts login with XSS-safe email hint and race guard',async()=>{
 const html=renderDashboardHtml();
 const cardSource=html.slice(html.indexOf('function agyAccountStatus('),html.indexOf('function renderAgyAccounts('));
 const loginStartIdx=html.indexOf('var agyLoginTargetEmail =');
 const loginEndIdx=html.indexOf("var bAgyLogin = document.getElementById('btnAgyLogin');",loginStartIdx);
 assert.ok(loginStartIdx>0&&loginEndIdx>loginStartIdx,'expected AGY login helper slice');
 const loginSource=html.slice(loginStartIdx,loginEndIdx);

 const makeNode=(tag,className,textContent)=>{
  const listeners=Object.create(null);
  const attrs=Object.create(null);
  const node={
   tag,
   className:className||'',
   _text:textContent==null?'':String(textContent),
   children:[],
   dataset:{},
   style:{},
   disabled:false,
   value:'',
   href:'',
   get textContent(){return this._text;},
   set textContent(v){this._text=v==null?'':String(v);this.children=[];},
   setAttribute(k,v){attrs[k]=String(v);},
   getAttribute(k){return Object.prototype.hasOwnProperty.call(attrs,k)?attrs[k]:null;},
   appendChild(n){this.children.push(n);return n;},
   addEventListener(evt,fn){if(!listeners[evt])listeners[evt]=[];listeners[evt].push(fn);},
   click(){for(const fn of listeners.click||[])fn({stopPropagation(){}});}
  };
  return node;
 };
 const textOf=(n)=>typeof n.textContent==='string'&&(!n.children||n.children.length===0)?n.textContent:n.children.map(textOf).join('');
 const findNode=(root,pred)=>{
  if(!root)return null;
  if(pred(root))return root;
  for(const ch of root.children||[]){const found=findNode(ch,pred);if(found)return found;}
  return null;
 };

 const domIds={
  agyLoginHint:makeNode('div','quick-station-meta mb-2'),
  agyLoginWait:makeNode('div','quick-station-meta'),
  agyLoginStep:makeNode('div'),
  agyLoginResult:makeNode('div'),
  agyLoginRetry:makeNode('div'),
  agyLoginCode:makeNode('input'),
  btnAgySubmitCode:makeNode('button'),
  agyLoginLink:makeNode('a'),
  agyLoginCountdown:makeNode('b')
 };
 domIds.agyLoginHint.style.display='none';

 const apiCalls=[],modalsOpened=[],modalsClosed=[],intervals=[];
 let resolvePendingStart=null;
 let nextIntervalId=1;

 const ctx=vm.createContext({
  el:makeNode,
  currentLang:'pl',
  document:{
   getElementById:(id)=>domIds[id]||null,
   createTextNode:(txt)=>({tag:'#text',textContent:String(txt),children:[]})
  },
  svgIcon:(name,cls)=>{const s=makeNode('svg','ico '+cls);s.iconName=name;return s;},
  accountDetails:{open(){}},
  bindAccountDetailsCard(){},
  t:(k)=>k,
  agyT:(pl,en)=>ctx.currentLang==='pl'?pl:en,
  agyLogin:null,
  agyData:{events:[],queue:[]},
  agyTests:{},
  agyCheckPending:null,
  agyCheckExpanded:{},
  attachCardDragListeners(){},
  agyIconButton:()=>makeNode('button','btn-icon'),
  agyCheckAccounts(){},
  agyUsageBlock:()=>makeNode('div','agy-usage'),
  agyAction(){},
  loadAgyAccounts(){},
  openModal:(id)=>modalsOpened.push(id),
  closeModal:(id)=>modalsClosed.push(id),
  apiCall:(url,method,body)=>{
   apiCalls.push({url,method,body});
   if(url==='/agent-lb/api/agy/login/start'&&resolvePendingStart==='defer'){
    return new Promise((r)=>{resolvePendingStart=r;});
   }
   return Promise.resolve({ok:true,loginId:'login-1',url:'https://accounts.google.com/o/oauth2/auth',expiresInMs:60000});
  },
  setInterval:(fn,ms)=>{const id=nextIntervalId++;intervals.push({id,fn,ms});return id;},
  clearInterval:(id)=>{const idx=intervals.findIndex(x=>x.id===id);if(idx>=0)intervals.splice(idx,1);},
  fmtNum:String,
  Date,
  Math
 });
 vm.runInContext(cardSource,ctx);
 vm.runInContext(loginSource,ctx);

 // 1. auth_invalid renders relogin CTA inside .card-error-box.is-bad and clicking triggers login + XSS-safe hint
 const xssEmail='<img src=x onerror=alert(1)>@example.com';
 const authInvalidCard=ctx.renderAgyCard({
  id:'agy-invalid',
  email:xssEmail,
  enabled:true,
  diagnostics:{status:'auth_invalid',checkedAt:100}
 },0,['agy-invalid']);
 const errBox=findNode(authInvalidCard,n=>n.className&&n.className.includes('card-error-box is-bad'));
 assert.ok(errBox,'expected .card-error-box.is-bad for auth_invalid');
 const reloginBtn=findNode(errBox,n=>n.getAttribute&&n.getAttribute('data-agy-relogin')==='agy-invalid');
 assert.ok(reloginBtn,'expected [data-agy-relogin] inside .card-error-box.is-bad');
 assert.equal(reloginBtn.type,'button');
 assert.match(reloginBtn.className,/\bbtn-accent\b/);
 assert.match(reloginBtn.className,/\bagy-relogin-btn\b/);
 assert.equal(reloginBtn.children[0].iconName,'key');
 assert.equal(textOf(reloginBtn),'Zaloguj ponownie');

 reloginBtn.click();
 await Promise.resolve();
 assert.equal(modalsOpened[0],'modalAgyLogin');
 assert.equal(apiCalls[0].url,'/agent-lb/api/agy/login/start');
 assert.equal(apiCalls[0].method,'POST');
 assert.equal(domIds.agyLoginHint.style.display,'block');
 assert.equal(domIds.agyLoginHint.textContent,'Wybierz w Google konto: '+xssEmail);
 assert.equal(domIds.agyLoginHint.children.length,0,'hint must use textContent with 0 injected HTML children');
 ctx.agyCloseLogin();

 // 2. health.reason === 'auth_required' also renders relogin CTA (tested in EN locale)
 ctx.currentLang='en';
 const authRequiredCard=ctx.renderAgyCard({
  id:'agy-health-auth',
  email:'user@example.com',
  enabled:true,
  health:{reason:'auth_required',requiresReview:true,until:null}
 },0,['agy-health-auth']);
 const reqErrBox=findNode(authRequiredCard,n=>n.className&&n.className.includes('card-error-box is-bad'));
 const reqBtn=findNode(reqErrBox,n=>n.getAttribute&&n.getAttribute('data-agy-relogin')==='agy-health-auth');
 assert.ok(reqBtn,'expected [data-agy-relogin] for health.reason === auth_required');
 assert.equal(textOf(reqBtn),'Log in again');

 // 3. Passing a DOM Event object clears #agyLoginHint
 ctx.agyStartLogin({type:'click'});
 await Promise.resolve();
 assert.equal(domIds.agyLoginHint.style.display,'none');
 assert.equal(domIds.agyLoginHint.textContent,'');
 ctx.agyCloseLogin();

 // 4. Closing modal while /login/start is in flight cancels late loginId and avoids orphan timer
 apiCalls.length=0;
 intervals.length=0;
 resolvePendingStart='defer';
 ctx.agyStartLogin('race@example.com');
 const finishStart=resolvePendingStart;
 ctx.agyCloseLogin();
 finishStart({ok:true,loginId:'orphan-99',url:'https://accounts.google.com/o/oauth2/auth',expiresInMs:60000});
 await Promise.resolve();
 assert.equal(intervals.length,0,'late /login/start after close must not start an orphan timer');
 assert.deepEqual(apiCalls.map(c=>[c.url,JSON.parse(JSON.stringify(c.body))]),[
  ['/agent-lb/api/agy/login/start',{}],
  ['/agent-lb/api/agy/login/cancel',{loginId:'orphan-99'}]
 ]);

 // 5. Non-auth restrictions (forbidden / validation_required) do NOT render relogin CTA
 for(const status of ['forbidden','validation_required']){
  const nonAuthCard=ctx.renderAgyCard({
   id:'agy-'+status,
   email:'other@example.com',
   enabled:true,
   diagnostics:{status,checkedAt:100}
  },0,['agy-'+status]);
  const nonAuthErr=findNode(nonAuthCard,n=>n.className&&n.className.includes('card-error-box is-bad'));
  assert.ok(nonAuthErr,`expected .card-error-box.is-bad for ${status}`);
  assert.equal(findNode(nonAuthErr,n=>n.getAttribute&&n.getAttribute('data-agy-relogin')),null,`${status} must not render [data-agy-relogin]`);
 }
});

test('AGY card renders ToS banner, ToS badge, and clickable safe appeal/verification links without duplicates', async () => {
 const html = renderDashboardHtml();
 const cardSource = html.slice(html.indexOf('function agyAccountStatus('), html.indexOf('function renderAgyAccounts('));
 const testSource = html.slice(html.indexOf('function agyTestAccount('), html.indexOf('function agyIconButton('));
 const el = (tag, className, textContent) => ({
  tag, className: className || '', textContent: textContent || '', children: [], dataset: {}, style: {},
  setAttribute(k, v) { this[k] = v; }, appendChild(n) { this.children.push(n); return n; }, addEventListener() {}
 });
 const findAll = (root, pred, out = []) => {
  if (!root) return out;
  if (pred(root)) out.push(root);
  for (const ch of root.children || []) findAll(ch, pred, out);
  return out;
 };

 for (const [lang, expectedBadge, expectedBanner, expectedAppeal] of [
  ['pl', 'Blokada ToS', 'Blokada regulaminowa Google (ToS)', 'Złóż odwołanie w Google'],
  ['en', 'ToS Ban', 'Google Terms of Service ban', 'Submit Google appeal'],
 ]) {
  const ctx = vm.createContext({
   el, currentLang: lang, accountDetails: { open() {} }, bindAccountDetailsCard() {},
   t: k => k, agyT: (pl, en) => lang === 'pl' ? pl : en,
   agyData: { accounts: [], events: [], queue: [] }, agyTests: {},
   agyCheckPending: null, agyCheckExpanded: {}, attachCardDragListeners() {},
   agyIconButton: () => el('button'), agyCheckAccounts() {}, agyUsageBlock: () => el('div', 'agy-usage'),
   fmtNum: String,
  });
  vm.runInContext(cardSource, ctx);
  const appealUrl = 'https://support.google.com/accounts/contact/suspended?p=agy';
  const card = ctx.renderAgyCard({
   id: 'agy-tos',
   email: 'tos@example.com',
   enabled: true,
   health: {
    reason: 'tos_violation',
    requiresReview: true,
    appealUrl,
    validationUrl: 'https://evil.example/phish',
   },
   diagnostics: {
    status: 'available',
    checkedAt: 100,
    appealUrl,
   },
  }, 0, ['agy-tos']);

  const badges = card.children.find(n => n.className === 'card-header').children[0].children;
  assert.ok(badges.some(n => n.className === 'badge error' && n.textContent === expectedBadge));

  const body = card.children.find(n => n.className === 'card-body');
  const errBox = body.children.find(n => n.className && n.className.includes('card-error-box is-bad'));
  assert.ok(errBox, 'expected .card-error-box.is-bad for tos_violation');
  assert.ok(errBox.children.some(n => n.tag === 'span' && n.textContent === expectedBanner));

  const links = findAll(errBox, n => n.tag === 'a');
  assert.equal(links.length, 1, 'should deduplicate identical URLs and reject untrusted URLs');
  assert.equal(links[0].href, appealUrl);
  assert.equal(links[0].target, '_blank');
  assert.equal(links[0].rel, 'noopener noreferrer');
  assert.equal(links[0].textContent, expectedAppeal);
 }

 // Verify agyTestAccount triggers loadAgyAccounts() when restriction is returned and skips if session is stale.
 let loads = 0;
 let renders = 0;
 const testCtx = vm.createContext({
  agyTests: {},
  agyData: { accounts: [{ id: 'a' }] },
  pollGeneration: 1,
  dashboardAuthed: true,
  t: k => k,
  renderAgyAccounts: () => { renders++; },
  loadAgyAccounts: async () => { loads++; },
  apiCall: async () => ({ ok: false, error: 'ToS', restriction: 'tos_violation', appealUrl: 'https://support.google.com/appeal' }),
 });
 vm.runInContext(testSource, testCtx);
 await testCtx.agyTestAccount({ id: 'a' });
 assert.equal(loads, 1);
 assert.ok(renders >= 2);
});

test('unified agyTestAccount orchestrates check, subscription and test with duplicate suppression, partial failures and stale-session guards', async () => {
 const html = renderDashboardHtml();
 const testSource = html.slice(html.indexOf('function agyTestAccount('), html.indexOf('function agyIconButton('));

 function createCtx(handler) {
  const calls = [];
  const notices = [];
  let loads = 0;
  let renders = 0;
  const ctx = vm.createContext({
   agyTests: {},
   agyCheckPending: null,
   agyCheckExpanded: {},
   agyCheckFeedback: Object.create(null),
   agyData: { accounts: [{ id: 'a' }, { id: 'b' }] },
   pollGeneration: 1,
   dashboardAuthed: true,
   t: (k, vars) => vars ? `${k}:${JSON.stringify(vars)}` : k,
   agyT: pl => pl,
   note: (kind, text) => notices.push({ kind, text }),
   renderAgyAccounts: () => { renders++; },
   loadAgyAccounts: async () => { loads++; },
   apiCall: (url, method, body) => {
    calls.push({ url, method, body });
    return handler(url, method, body);
   },
  });
  vm.runInContext(testSource, ctx);
  return { ctx, calls, notices, stats: () => ({ loads, renders }) };
 }

 // 1. Happy path + phase ordering (check & subscription before test) + duplicate click suppression
 let resolveCheck;
 const f1 = createCtx((url) => {
  if (url === '/agent-lb/api/agy/accounts/check') return new Promise(r => { resolveCheck = r; });
  if (url === '/agent-lb/api/agy/accounts/subscription') return Promise.resolve({ ok: true });
  if (url === '/agent-lb/api/agy/accounts/test') return Promise.resolve({ ok: true, ms: 245, model: 'gemini-3.8-flash-high' });
  throw new Error('unexpected ' + url);
 });
 const p1 = f1.ctx.agyTestAccount({ id: 'a' });
 assert.equal(f1.ctx.agyTests.a.running, true);
 assert.equal(f1.ctx.agyCheckPending.id, 'a');
 assert.equal(f1.ctx.agyCheckExpanded.a, true);
 // Duplicate click on same or another account while in flight is suppressed
 await f1.ctx.agyTestAccount({ id: 'a' });
 await f1.ctx.agyTestAccount({ id: 'b' });
 await new Promise(r => setImmediate(r));
 assert.deepEqual(f1.calls.map(c => c.url), [
  '/agent-lb/api/agy/accounts/check',
  '/agent-lb/api/agy/accounts/subscription',
 ], 'phase 1 must run check and subscription before phase 2 test');
 resolveCheck({ ok: true, checked: 1, failed: 0 });
 await p1;
 assert.deepEqual(f1.calls.map(c => c.url), [
  '/agent-lb/api/agy/accounts/check',
  '/agent-lb/api/agy/accounts/subscription',
  '/agent-lb/api/agy/accounts/test',
 ]);
 assert.equal(f1.ctx.agyCheckPending, null);
 assert.equal(f1.ctx.agyTests.a.ok, true);
 assert.equal(f1.ctx.agyTests.a.ms, 245);
 assert.equal(f1.ctx.agyCheckFeedback.a.kind, 'ok');
 assert.match(f1.ctx.agyCheckFeedback.a.text, /Sprawdzenie zakończone/);
 assert.equal(f1.notices[0].kind, 'ok');
 assert.equal(f1.stats().loads, 1);

 // 2. Partial failure: check returns 409 busy while subscription & test still succeed
 const f2 = createCtx(async (url) => {
  if (url === '/agent-lb/api/agy/accounts/check') return { ok: false, status: 409, error: 'AGY check already running' };
  if (url === '/agent-lb/api/agy/accounts/subscription') return { ok: true };
  if (url === '/agent-lb/api/agy/accounts/test') return { ok: true, ms: 120, model: 'gemini-3.8-flash-high' };
 });
 await f2.ctx.agyTestAccount({ id: 'a' });
 assert.equal(f2.ctx.agyTests.a.ok, true);
 assert.equal(f2.ctx.agyCheckFeedback.a.kind, 'busy');
 assert.equal(f2.ctx.agyCheckFeedback.a.status, 409);
 assert.match(f2.ctx.agyCheckFeedback.a.text, /Test OK \(120 ms\)/);
 assert.match(f2.ctx.agyCheckFeedback.a.text, /Inne sprawdzenie już trwa/);
 assert.equal(f2.stats().loads, 1);

 // 3. Partial failure: subscription fails while check & test succeed
 const f3 = createCtx(async (url) => {
  if (url === '/agent-lb/api/agy/accounts/check') return { ok: true, checked: 1, failed: 0 };
  if (url === '/agent-lb/api/agy/accounts/subscription') return { ok: false, error: 'Google HTTP 503' };
  if (url === '/agent-lb/api/agy/accounts/test') return { ok: true, ms: 90, model: 'gemini-3.8-flash-high' };
 });
 await f3.ctx.agyTestAccount({ id: 'a' });
 assert.equal(f3.ctx.agyTests.a.ok, true);
 assert.equal(f3.ctx.agyCheckFeedback.a.kind, 'error');
 assert.match(f3.ctx.agyCheckFeedback.a.text, /Subskrypcja: Google HTTP 503/);

 // 4. Auth failure (apiCall returns null on 401/403) aborts before test without error toast or reload
 const f4 = createCtx(async () => null);
 await f4.ctx.agyTestAccount({ id: 'a' });
 assert.equal(f4.calls.length, 2, 'must not call accounts/test after auth failure in phase 1');
 assert.equal(f4.ctx.agyCheckPending, null);
 assert.equal(f4.ctx.agyTests.a, undefined);
 assert.equal(f4.ctx.agyCheckFeedback.a, undefined);
 assert.equal(f4.notices.length, 0);
 assert.equal(f4.stats().loads, 0);

 // 5. Stale session (logout mid-flight) discards outcome and skips refresh
 let releaseStale;
 const f5 = createCtx((url) => {
  if (url === '/agent-lb/api/agy/accounts/check') return new Promise(r => { releaseStale = r; });
  return Promise.resolve({ ok: true });
 });
 const p5 = f5.ctx.agyTestAccount({ id: 'a' });
 f5.ctx.pollGeneration++;
 f5.ctx.dashboardAuthed = false;
 releaseStale({ ok: true, checked: 1, failed: 0 });
 await p5;
 assert.equal(f5.calls.length, 2, 'stale session must not invoke phase 2 test');
 assert.equal(f5.ctx.agyCheckPending, null);
 assert.equal(f5.stats().loads, 0);

 // 6. Logout + quick re-login + re-click on same account: stale .finally() must not clear the new session's lock/running state
 const pendingChecks = [];
 const f6 = createCtx((url) => {
  if (url === '/agent-lb/api/agy/accounts/check') return new Promise(r => { pendingChecks.push(r); });
  if (url === '/agent-lb/api/agy/accounts/subscription') return Promise.resolve({ ok: true });
  return Promise.resolve({ ok: true, ms: 55, model: 'gemini-3.8-flash-high' });
 });
 const staleRun = f6.ctx.agyTestAccount({ id: 'a' });
 // Simulate logout clearing state and quick re-login starting a fresh run on the same account
 f6.ctx.pollGeneration++;
 f6.ctx.agyCheckPending = null;
 f6.ctx.agyTests = {};
 const freshRun = f6.ctx.agyTestAccount({ id: 'a' });
 const freshPending = f6.ctx.agyCheckPending;
 const freshTest = f6.ctx.agyTests.a;
 pendingChecks[0]({ ok: true, checked: 1, failed: 0 });
 await staleRun;
 assert.equal(f6.ctx.agyCheckPending, freshPending, 'stale finally must not clear fresh agyCheckPending');
 assert.equal(f6.ctx.agyTests.a, freshTest, 'stale finally must not clear fresh agyTests[id]');
 pendingChecks[1]({ ok: true, checked: 1, failed: 0 });
 await freshRun;
 assert.equal(f6.ctx.agyCheckPending, null);
 assert.equal(f6.ctx.agyTests.a.ok, true);

 // 7. Restricted diagnostics (e.g. subscription_required) must not show green "access OK" even if subscription & model test pass
 const f7 = createCtx(async (url) => {
  if (url === '/agent-lb/api/agy/accounts/check') {
   return { ok: true, checked: 1, failed: 0, restricted: 1, diagnosticsStatus: 'subscription_required' };
  }
  if (url === '/agent-lb/api/agy/accounts/subscription') return { ok: true };
  if (url === '/agent-lb/api/agy/accounts/test') return { ok: true, ms: 11819, model: 'gemini-4-hydrogen-low' };
 });
 await f7.ctx.agyTestAccount({ id: 'a' });
 assert.equal(f7.ctx.agyTests.a.ok, true);
 assert.equal(f7.ctx.agyCheckFeedback.a.kind, 'error');
 assert.match(f7.ctx.agyCheckFeedback.a.text, /Test OK \(11819 ms\)/);
 assert.match(f7.ctx.agyCheckFeedback.a.text, /Dostęp: Wymagana subskrypcja/);
 assert.doesNotMatch(f7.ctx.agyCheckFeedback.a.text, /dostęp, subskrypcja i test OK/);
 assert.equal(f7.notices[0].kind, 'error');
});

test('account card details show non-available diagnostic check stages with HTTP status', () => {
 const html = renderDashboardHtml();
 const source = html.slice(html.indexOf('function agyAccountStatus('), html.indexOf('function renderAgyAccounts('));
 const el = (tag, className, textContent) => ({
  tag, className, textContent, children: [], dataset: {}, style: {}, attrs: {}, listeners: {},
  setAttribute(k, v) { this.attrs[k] = String(v); },
  getAttribute(k) { return this.attrs[k]; },
  appendChild(n) { this.children.push(n); },
  addEventListener(ev, fn) { this.listeners[ev] = fn; },
 });
 const ctx = vm.createContext({
  el, currentLang: 'pl', accountDetails: { open() {} }, bindAccountDetailsCard() {},
  t: k => k, agyT: pl => pl, agyData: { events: [], queue: [] }, agyTests: {},
  agyCheckPending: null, agyCheckExpanded: { a: true }, attachCardDragListeners() {},
  agyIconButton: () => el('button'), agyTestAccount() {}, agyUsageBlock: () => el('div'), fmtNum: String,
 });
 vm.runInContext(source, ctx);
 const account = {
  id: 'a', email: 'starter@example.com', enabled: true,
  diagnostics: {
   status: 'available',
   checkedAt: 100,
   checks: {
    oauth: { status: 'available', reason: 'cached_access_token', httpStatus: null },
    metadata: { status: 'available', reason: 'metadata_available', httpStatus: 200 },
    models: { status: 'available', reason: 'access_available', httpStatus: 200 },
    quotaSummary: { status: 'subscription_required', reason: 'subscription_required', httpStatus: 403 },
   },
   telemetry: {},
  },
 };
 const card = ctx.renderAgyCard(account, 0, ['a']);
 const more = card.children.find(n => n.tag === 'details' && n.className === 'agy-details');
 const diag = more.children.find(n => n.className === 'agy-diag');
 const stageLines = diag.children.filter(n => n.className === 'dim agy-diag-stage');
 assert.equal(stageLines.length, 1);
 assert.equal(stageLines[0].textContent, 'Podsumowanie limitów: Google nie udostępnił podsumowania limitów (HTTP 403)');
});

test('dashboard AGY column exposes collapsible AGY CLI command reference with copy triggers and PL/EN i18n', () => {
 const html = renderDashboardHtml();
 assert.match(html, /id="agyCliDetails"/);
 assert.match(html, /id="agyCliList"/);
 for (const cmd of [
  'agent-lb agy status',
  'agent-lb agy quota',
  'agent-lb agy status --json',
  'agent-lb agy pin none',
  'agent-lb agy clear-health <id>',
  'agent-lb agy disable <id>',
 ]) {
  assert.ok(html.includes(`data-agy-cli-cmd="${cmd}"`), `missing copy button for ${cmd}`);
 }
 assert.match(html, /agyCliTitle:\s*'Komendy CLI AGY'/);
 assert.match(html, /agyCliTitle:\s*'AGY CLI Commands'/);
});
