// extension.js — CodeGuard v3  (sidebar panel + secret storage + always-on Groq)
'use strict';

const vscode = require('vscode');
const path   = require('path');
const { PATTERNS }    = require('./patterns');
const { runGroqScan, runGroqLineScan, runGroqKeywordSuggestion } = require('./groq');

const SECRET_KEY = 'codeguard.groqToken';
const CUSTOM_KEYWORDS_KEY = 'codeguard.customCriticalKeywords';
const LEARNED_KEYWORDS_KEY = 'codeguard.learnedCriticalKeywords';
const LEARNING_STATS_KEY = 'codeguard.keywordLearningStats';
const LEARNING_SIGNALS_KEY = 'codeguard.keywordLearningSignals';

// ─── Global state ─────────────────────────────────────────────────────────────
let diagnosticCollection;
let aiDiagnosticCollection;
let statusBarItem;
let decorationTypes   = {};
let aiDecorationTypes = {};
let resolvedDecorationType;
let issueLog          = [];
let outputChannel;
let panelProvider;          // reference to sidebar provider so we can push state
let aiScanQueue = Promise.resolve();
let extensionContext;
let resolvedFindings = new Set();
let codeLensProvider;
const regexScanTimers = new Map();
const LIVE_REGEX_DELAY_MS = 250;

// ─── Icons ────────────────────────────────────────────────────────────────────
const ICONS = {
  critical:`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="#ff3b3b"/><text x="8" y="12" text-anchor="middle" font-size="10" font-weight="bold" fill="white">!</text></svg>`,
  high:    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><polygon points="8,1 15,14 1,14" fill="#ff8c00"/><text x="8" y="13" text-anchor="middle" font-size="9" font-weight="bold" fill="white">!</text></svg>`,
  medium:  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect x="1" y="1" width="14" height="14" rx="2" fill="#f5c400"/><text x="8" y="12" text-anchor="middle" font-size="10" font-weight="bold" fill="#333">!</text></svg>`,
  low:     `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="#4db8ff"/><text x="8" y="12" text-anchor="middle" font-size="10" font-weight="bold" fill="white">i</text></svg>`,
  ai:      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="#a855f7"/><text x="8" y="12" text-anchor="middle" font-size="8" font-weight="bold" fill="white">AI</text></svg>`,
  resolved:`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><polygon points="8,1 15,14 1,14" fill="#00c853"/><text x="8" y="13" text-anchor="middle" font-size="10" font-weight="bold" fill="white">✓</text></svg>`,
};
const svgUri = svg => vscode.Uri.parse(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`);

const DECO_CFG = {
  critical:{ bg:'rgba(255,59,59,0.08)',  border:'rgba(255,59,59,0.45)',  ruler:'rgba(255,59,59,0.9)',  label:' CRITICAL', icon:'critical' },
  high:    { bg:'rgba(255,140,0,0.08)',  border:'rgba(255,140,0,0.4)',   ruler:'rgba(255,140,0,0.9)',  label:' HIGH',     icon:'high'     },
  medium:  { bg:'rgba(245,196,0,0.06)', border:'rgba(245,196,0,0.35)',  ruler:'rgba(245,196,0,0.8)',  label:' MEDIUM',   icon:'medium'   },
  low:     { bg:'rgba(77,184,255,0.05)',border:'rgba(77,184,255,0.3)',  ruler:'rgba(77,184,255,0.7)', label:' LOW',      icon:'low'      },
};

function makeDecoType(bg,border,ruler,label,iconKey){
  return vscode.window.createTextEditorDecorationType({
    gutterIconPath:svgUri(ICONS[iconKey]), gutterIconSize:'70%',
    overviewRulerColor:ruler, overviewRulerLane:vscode.OverviewRulerLane.Right,
  });
}
function buildDecorationTypes(){
  for(const [sev,c] of Object.entries(DECO_CFG)){
    decorationTypes[sev]   = makeDecoType(c.bg,c.border,c.ruler,c.label,c.icon);
    aiDecorationTypes[sev] = makeDecoType('rgba(168,85,247,0.06)','rgba(168,85,247,0.35)','rgba(168,85,247,0.7)',` ${c.label.trim()}`,'ai');
  }
  resolvedDecorationType = makeDecoType('rgba(0,200,83,0.04)','rgba(0,200,83,0.35)','rgba(0,200,83,0.55)',' SAFE','resolved');
}

const toVsSev = s=>(s==='critical'||s==='high')?vscode.DiagnosticSeverity.Error:s==='medium'?vscode.DiagnosticSeverity.Warning:vscode.DiagnosticSeverity.Information;
const sevKey  = s=>['critical','high','medium','low'].includes(s)?s:'low';

function findingFingerprint(file,line,source,name,snippet){
  return `${file}|${line || ''}|${source || ''}|${name || ''}|${String(snippet || '').trim()}`;
}
function diagnosticNameFromMessage(message){
  const body=String(message||'').replace(/^\[CodeGuard(?: AI)?\]\s*/,'');
  if(body.startsWith('Custom Critical Keyword:')){
    const parts=body.split(':');
    return parts.length>=2 ? `${parts[0].trim()}: ${parts[1].trim()}` : body.trim();
  }
  return body.split(':')[0].trim();
}
function diagnosticFingerprint(document, diagnostic){
  const rel = vscode.workspace.asRelativePath(document.uri);
  const line = diagnostic.range.start.line + 1;
  const name = diagnosticNameFromMessage(diagnostic.message);
  const snippet = document.lineAt(diagnostic.range.start.line).text.trim();
  return findingFingerprint(rel,line,diagnostic.source,name,snippet);
}
async function persistResolvedFindings(){
  if(extensionContext) await extensionContext.globalState.update('codeguard.resolvedFindings', [...resolvedFindings]);
}

function applyDecos(uri,map,types){
  for(const ed of vscode.window.visibleTextEditors){
    if(ed.document.uri.toString()!==uri.toString())continue;
    for(const [sev,ranges] of Object.entries(map)) ed.setDecorations(types[sev]||types.low,ranges);
  }
}
function clearDecos(uri,types){
  applyDecos(uri,Object.fromEntries(Object.keys(types).map(k=>[k,[]])),types);
}
function applyResolvedDecos(uri,ranges){
  for(const ed of vscode.window.visibleTextEditors){
    if(ed.document.uri.toString()!==uri.toString()) continue;
    ed.setDecorations(resolvedDecorationType,ranges);
  }
}

// ─── Persist AI-enabled flag in globalState (survives restarts) ───────────────

function isCodeGuardEnabled(ctx){ return ctx.globalState.get('codeguard.enabled', true); }
async function setCodeGuardEnabled(ctx, val){ await ctx.globalState.update('codeguard.enabled', val); }
function isAiEnabled(ctx){ return ctx.globalState.get('codeguard.aiEnabled', false); }
async function setAiEnabled(ctx, val){ await ctx.globalState.update('codeguard.aiEnabled', val); }

// ─── Secret-stored token ──────────────────────────────────────────────────────
async function getToken(ctx){ return await ctx.secrets.get(SECRET_KEY) || ''; }
async function saveToken(ctx, token){ await ctx.secrets.store(SECRET_KEY, token.trim()); }
async function deleteToken(ctx){ await ctx.secrets.delete(SECRET_KEY); }
function normalizeKeyword(value){ return String(value||'').trim().replace(/\s+/g,''); }
function getCustomKeywords(ctx){ return ctx.globalState.get(CUSTOM_KEYWORDS_KEY, []); }
function getLearnedKeywords(ctx){ return ctx.globalState.get(LEARNED_KEYWORDS_KEY, []); }
function getAllCriticalKeywords(ctx){ return [...new Set([...getCustomKeywords(ctx),...getLearnedKeywords(ctx)])]; }
async function saveCustomKeywords(ctx, keywords){
  const clean=[...new Set(keywords.map(normalizeKeyword).filter(k=>k.length>=2))].sort((a,b)=>a.localeCompare(b));
  await ctx.globalState.update(CUSTOM_KEYWORDS_KEY, clean);
  return clean;
}
async function saveLearnedKeywords(ctx, keywords){
  const clean=[...new Set(keywords.map(normalizeKeyword).filter(k=>k.length>=2))].sort((a,b)=>a.localeCompare(b));
  await ctx.globalState.update(LEARNED_KEYWORDS_KEY, clean);
  return clean;
}
function escapeRegExp(value){ return String(value).replace(/[.*+?^${}()|[\]\\]/g,'\\$&'); }
const BLOCKED_LEARNED_KEYWORDS = new Set([
  'api','cfg','config','configuration','data','document','file','filetext','text','raw','rel','resp','response','request','req','res',
  'model','prompt','output','outputchannel','result','results','payload','body','headers','header','url','uri','path','name','id',
  'client','server','options','params','query','context','wsctx','max_file_chars','max_ctx_chars','max_ctx_files','maxfilechars',
  'maxctxchars','maxctxfiles','groq_api'
]);
const SENSITIVE_KEYWORD_RE = /(secret|token|key|apikey|api_key|apiKey|password|passwd|pwd|credential|cred|private|signing|auth|bearer|jwt|webhook|database|dburl|dsn|stripe|paypal|twilio|sendgrid|slack|aws|azure|gcp|firebase|oauth|session|cookie)/i;
const ACTIVE_PATTERN_IDS = new Set([
  'aws-access-key','aws-secret-key','gcp-api-key','gcp-service-account','azure-subscription-key',
  'github-token','gitlab-token','stripe-secret-key','stripe-restricted-key','paypal-token',
  'openai-key','anthropic-key','huggingface-token','slack-token','slack-webhook',
  'twilio-auth-token','sendgrid-key','db-connection-string','generic-api-key-assignment',
  'rsa-private-key','pgp-private-key','jwt-secret','dangerous-root-delete',
  'dangerous-root-permission','docker-root-privileged'
]);
const CUSTOM_KEYWORD_REGEX_SOURCE = '\\b<keyword>\\b\\s*[=:]\\s*([\\\'"]?)(?!process\\.env\\b|import\\.meta\\.env\\b|env\\b)[A-Za-z0-9_./+=:@-]{16,}\\1';
function isSensitiveKeywordName(keyword){
  const clean=normalizeKeyword(keyword);
  if(clean.length<4 || clean.length>64) return false;
  if(!/^[A-Za-z_$][A-Za-z0-9_$-]*$/.test(clean)) return false;
  if(BLOCKED_LEARNED_KEYWORDS.has(clean.toLowerCase())) return false;
  if(/^[A-Z0-9_]+$/.test(clean) && !SENSITIVE_KEYWORD_RE.test(clean)) return false;
  return SENSITIVE_KEYWORD_RE.test(clean);
}
function keywordAppearsInText(keyword, text){
  return new RegExp(`\\b${escapeRegExp(keyword)}\\b`).test(text);
}
function getVisibleKeywordRegex(){
  return CUSTOM_KEYWORD_REGEX_SOURCE;
}
function buildCriticalKeywordRegex(keyword){
  return new RegExp(`\\b${escapeRegExp(keyword)}\\b\\s*[=:]\\s*(['"]?)(?!process\\.env\\b|import\\.meta\\.env\\b|env\\b)[A-Za-z0-9_./+=:@-]{16,}\\1`,'gi');
}
function shouldUsePattern(pat){
  return ACTIVE_PATTERN_IDS.has(pat.id);
}
function extractAssignmentName(lineText){
  const match=String(lineText||'').match(/\b(?:const|let|var|final|private|public|protected|static|readonly|export\s+const)?\s*([A-Za-z_$][A-Za-z0-9_$-]{1,})\s*(?::[^=]+)?[=:]/);
  return match ? normalizeKeyword(match[1]) : '';
}
async function learnKeyword(ctx, keyword){
  const clean=normalizeKeyword(keyword);
  if(!isSensitiveKeywordName(clean)) return false;
  if(getAllCriticalKeywords(ctx).includes(clean)) return false;
  await saveLearnedKeywords(ctx,[...getLearnedKeywords(ctx),clean]);
  return true;
}
async function recordLearningSignal(ctx, keyword, signalId){
  const clean=normalizeKeyword(keyword);
  if(clean.length<3 || getAllCriticalKeywords(ctx).includes(clean)) return;
  const seen=new Set(ctx.globalState.get(LEARNING_SIGNALS_KEY, []));
  const signal=`${clean}|${signalId}`;
  if(seen.has(signal)) return;
  seen.add(signal);
  const stats=ctx.globalState.get(LEARNING_STATS_KEY, {});
  stats[clean]=(stats[clean]||0)+1;
  await ctx.globalState.update(LEARNING_SIGNALS_KEY,[...seen].slice(-500));
  await ctx.globalState.update(LEARNING_STATS_KEY,stats);
  if(stats[clean]>=2) await learnKeyword(ctx,clean);
}

// ─── Status bar ───────────────────────────────────────────────────────────────
function updateStatusBar(){
  let errors=0,warns=0;
  for(const col of [diagnosticCollection,aiDiagnosticCollection])
    col.forEach((_,d)=>{ errors+=d.filter(x=>x.severity===vscode.DiagnosticSeverity.Error).length; warns+=d.filter(x=>x.severity===vscode.DiagnosticSeverity.Warning).length; });
  if(errors+warns===0){ statusBarItem.text='CodeGuard OK'; statusBarItem.color=undefined; }
  else{ statusBarItem.text=`$(warning) ${errors} critical · ${warns} warn`; statusBarItem.color=errors>0?'#ff3b3b':'#f5c400'; }
  statusBarItem.show();
}

// ─── REGEX SCAN ───────────────────────────────────────────────────────────────
function regexScan(document){
  const text=document.getText();
  const rel=vscode.workspace.asRelativePath(document.uri);
  const diagnostics=[], decoMap={critical:[],high:[],medium:[],low:[]}, resolvedRanges=[], newIssues=[];
  for(const pat of PATTERNS){
    if(!shouldUsePattern(pat)) continue;
    const regex=new RegExp(pat.regex.source,pat.regex.flags); let m;
    while((m=regex.exec(text))!==null){
      const pos=document.positionAt(m.index), endPos=document.positionAt(m.index+m[0].length);
      const lineRange=document.lineAt(pos.line).range, sev=sevKey(pat.severity);
      const snippet=m[0].length>80?m[0].slice(0,77)+'...':m[0];
      const fingerprint=findingFingerprint(rel,pos.line+1,'CodeGuard',pat.name,document.lineAt(pos.line).text.trim());
      if(resolvedFindings.has(fingerprint)){
        resolvedRanges.push({range:lineRange});
        continue;
      }
      const diag=new vscode.Diagnostic(new vscode.Range(pos,endPos),`[CodeGuard] ${pat.name}: ${pat.message}`,toVsSev(pat.severity));
      diag.source='CodeGuard';
      if(pat.cwe) diag.code={value:pat.cwe,target:vscode.Uri.parse(`https://cwe.mitre.org/data/definitions/${pat.cwe.replace('CWE-','')}.html`)};
      diagnostics.push(diag); decoMap[sev].push({range:lineRange});
      newIssues.push({ source:'regex', timestamp:new Date().toISOString(), file:rel, line:pos.line+1, name:pat.name, severity:pat.severity.toUpperCase(), category:pat.category, cwe:pat.cwe, message:pat.message, snippet, fix:pat.fix, fingerprint });
      if(extensionContext && (pat.severity==='critical'||pat.severity==='high')){
        const learnedName=extractAssignmentName(document.lineAt(pos.line).text);
        if(learnedName) recordLearningSignal(extensionContext,learnedName,fingerprint).then(()=>panelProvider?.postState(extensionContext,{}));
      }
    }
  }
  if(extensionContext){
    for(const keyword of getAllCriticalKeywords(extensionContext)){
      const regex=buildCriticalKeywordRegex(keyword);
      let m;
      while((m=regex.exec(text))!==null){
        const pos=document.positionAt(m.index), endPos=document.positionAt(m.index+m[0].length);
        const lineRange=document.lineAt(pos.line).range;
        const lineText=document.lineAt(pos.line).text.trim();
        const snippet=m[0].length>80?m[0].slice(0,77)+'...':m[0];
        const name=`Custom Critical Keyword: ${keyword}`;
        const fingerprint=findingFingerprint(rel,pos.line+1,'CodeGuard',name,lineText);
        if(resolvedFindings.has(fingerprint)){
          resolvedRanges.push({range:lineRange});
          continue;
        }
        const diag=new vscode.Diagnostic(new vscode.Range(pos,endPos),`[CodeGuard] ${name}: Personalized critical keyword detected.`,vscode.DiagnosticSeverity.Error);
        diag.source='CodeGuard';
        diagnostics.push(diag);
        decoMap.critical.push({range:lineRange});
        newIssues.push({ source:'regex', timestamp:new Date().toISOString(), file:rel, line:pos.line+1, name, severity:'CRITICAL', category:'Personalized Keywords', cwe:'CWE-798', message:'Personalized critical keyword detected.', snippet, fix:'Move the value to an environment variable or secret manager if this is sensitive.', fingerprint });
      }
    }
  }
  diagnosticCollection.set(document.uri,diagnostics);
  applyDecos(document.uri,decoMap,decorationTypes);
  applyResolvedDecos(document.uri,resolvedRanges);
  issueLog=issueLog.filter(i=>!(i.file===rel&&i.source==='regex'));
  issueLog.push(...newIssues);
  return {diagnostics,newIssues};
}

// ─── AI SCAN ──────────────────────────────────────────────────────────────────
function scheduleRegexScan(document, ctx){
  if(!isCodeGuardEnabled(ctx)) return;
  if(document.uri.scheme !== 'file' && document.uri.scheme !== 'untitled') return;

  const key = document.uri.toString();
  const existing = regexScanTimers.get(key);
  if(existing) clearTimeout(existing);

  const timer = setTimeout(()=>{
    regexScanTimers.delete(key);
    regexScan(document);
    updateStatusBar();
    codeLensProvider?.refresh();
    panelProvider?.postState(ctx,{});
  }, LIVE_REGEX_DELAY_MS);

  regexScanTimers.set(key, timer);
}

async function aiScan(document, ctx){
  const token = await getToken(ctx);
  if(!token) return;

  panelProvider?.postState(ctx,{scanning:true});
  try{
    const result = await runGroqScan(document, outputChannel, token);
    if(!result?.issues) return;

    const diagnostics=[], decoMap={critical:[],high:[],medium:[],low:[]}, newIssues=[];
    const rel=vscode.workspace.asRelativePath(document.uri);

    for(const issue of result.issues){
      const lineNo=Math.min(Math.max((issue.line||1)-1,0),document.lineCount-1);
      const lineRange=document.lineAt(lineNo).range, sev=sevKey(issue.severity);
      const fingerprint=findingFingerprint(rel,lineNo+1,'CodeGuard AI (Groq)',issue.title,document.lineAt(lineNo).text.trim());
      if(resolvedFindings.has(fingerprint)) continue;
      const diag=new vscode.Diagnostic(lineRange,`[CodeGuard AI] ${issue.title}: ${issue.description}`,toVsSev(issue.severity));
      diag.source='CodeGuard AI (Groq)';
      if(issue.cwe) diag.code={value:issue.cwe,target:vscode.Uri.parse(`https://cwe.mitre.org/data/definitions/${issue.cwe.replace('CWE-','')}.html`)};
      diagnostics.push(diag); decoMap[sev].push({range:lineRange});

      outputChannel.appendLine(`[${issue.severity.toUpperCase()}] ${issue.title}${issue.line?` - Line ${issue.line}`:``}`);
      outputChannel.appendLine(`   ${issue.description}`);
      if(issue.snippet) outputChannel.appendLine(`   Code: ${issue.snippet}`);
      outputChannel.appendLine(`   Fix: ${issue.fix}\n`);

      newIssues.push({ source:'ai', timestamp:new Date().toISOString(), file:rel, line:issue.line||null, name:issue.title, severity:issue.severity.toUpperCase(), category:issue.category, cwe:issue.cwe, message:issue.description, snippet:issue.snippet, fix:issue.fix, confidence:issue.confidence, fingerprint });
    }

    aiDiagnosticCollection.set(document.uri,diagnostics);
    applyDecos(document.uri,decoMap,aiDecorationTypes);
    issueLog=issueLog.filter(i=>!(i.file===rel&&i.source==='ai'));
    issueLog.push(...newIssues);
    if(result.summary) outputChannel.appendLine(`Summary: ${result.summary}`);

    const critical=result.issues.filter(i=>i.severity==='critical').length;
    if(result.issues.length>0){
      vscode.window.showWarningMessage(
        critical>0?`Groq AI: ${critical} critical in ${path.basename(rel)}`:`Groq AI: ${result.issues.length} issue(s) in ${path.basename(rel)}`,
        'View Report'
      ).then(c=>{ if(c) vscode.commands.executeCommand('codeguard.showReport'); });
    }
  } catch(err){
    vscode.window.showErrorMessage(`CodeGuard AI: ${err.message}`);
    outputChannel.appendLine(`Groq error: ${err.message}`);
  } finally {
    panelProvider?.postState(ctx,{scanning:false, lastScan: new Date().toLocaleTimeString()});
    updateStatusBar();
  }
}

function queueAiScan(doc,ctx){ aiScanQueue=aiScanQueue.then(()=>aiScan(doc,ctx)).catch(()=>{}); }
function clearDocumentState(document){
  diagnosticCollection.delete(document.uri);
  aiDiagnosticCollection.delete(document.uri);
  clearDecos(document.uri, decorationTypes);
  clearDecos(document.uri, aiDecorationTypes);
  applyResolvedDecos(document.uri,[]);
  const rel = vscode.workspace.asRelativePath(document.uri);
  issueLog = issueLog.filter(i=>i.file!==rel);
}

function clearVisibleState(){
  diagnosticCollection.clear();
  aiDiagnosticCollection.clear();
  for(const ed of vscode.window.visibleTextEditors){
    clearDecos(ed.document.uri,decorationTypes);
    clearDecos(ed.document.uri,aiDecorationTypes);
    applyResolvedDecos(ed.document.uri,[]);
  }
  issueLog=[];
  updateStatusBar();
  codeLensProvider?.refresh();
}

// ─── Sidebar panel provider ───────────────────────────────────────────────────
class CodeGuardPanelProvider {
  constructor(ctx){ this._ctx=ctx; this._view=null; }

  resolveWebviewView(view){
    this._view=view;
    view.webview.options={ enableScripts:true };
    view.webview.html=this._html();

    // Extension → Webview: push current state when panel becomes visible
    view.onDidChangeVisibility(()=>{ if(view.visible) this.postState(this._ctx,{}); });
    this.postState(this._ctx,{});

    // Webview → Extension: handle messages
    view.webview.onDidReceiveMessage(async msg=>{
      const ctx=this._ctx;
      switch(msg.command){

        case 'toggleCodeGuard':
          const enabled=!isCodeGuardEnabled(ctx);
          await setCodeGuardEnabled(ctx,enabled);
          if(!enabled) clearVisibleState();
          else if(vscode.window.activeTextEditor) regexScan(vscode.window.activeTextEditor.document);
          updateStatusBar();
          this.postState(ctx,{ status: enabled?'CodeGuard is on.':'CodeGuard is off.' });
          break;

        case 'saveToken':
          await saveToken(ctx, msg.token);
          this.postState(ctx,{ status:'Token saved. Groq stays idle until you click Use Groq.' });
          outputChannel.appendLine('Groq token saved to secure storage.');
          break;

        case 'deleteToken':
          await deleteToken(ctx);
          this.postState(ctx,{ status:'Token deleted. Paste a new one to re-enable Groq.' });
          outputChannel.appendLine('Groq token deleted.');
          break;

        case 'toggleAI':
          const next=!isAiEnabled(ctx);
          await setAiEnabled(ctx,next);
          this.postState(ctx,{ status: next?'Groq enabled for manual scans.':'Groq disabled.' });
          break;

        case 'addKeyword':
          const keyword=normalizeKeyword(msg.keyword);
          if(!keyword){ this.postState(ctx,{status:'Enter a keyword first.'}); return; }
          await saveCustomKeywords(ctx,[...getCustomKeywords(ctx),keyword]);
          if(vscode.window.activeTextEditor) regexScan(vscode.window.activeTextEditor.document);
          updateStatusBar();
          codeLensProvider?.refresh();
          this.postState(ctx,{ status:`Added critical keyword: ${keyword}` });
          break;

        case 'removeKeyword':
          await saveCustomKeywords(ctx,getCustomKeywords(ctx).filter(k=>k!==msg.keyword));
          await saveLearnedKeywords(ctx,getLearnedKeywords(ctx).filter(k=>k!==msg.keyword));
          if(vscode.window.activeTextEditor) regexScan(vscode.window.activeTextEditor.document);
          updateStatusBar();
          codeLensProvider?.refresh();
          this.postState(ctx,{ status:`Removed critical keyword: ${msg.keyword}` });
          break;

        case 'clearLearnedKeywords':
          await saveLearnedKeywords(ctx,[]);
          if(vscode.window.activeTextEditor) regexScan(vscode.window.activeTextEditor.document);
          updateStatusBar();
          codeLensProvider?.refresh();
          this.postState(ctx,{ status:'Cleared learned keywords.' });
          break;

        case 'learnKeywordsWithGroq':
          const learnEditor=vscode.window.activeTextEditor;
          if(!learnEditor){ this.postState(ctx,{status:'Open a file first.'}); return; }
          if(!isCodeGuardEnabled(ctx)){ this.postState(ctx,{status:'CodeGuard is off.'}); return; }
          const learnToken=await getToken(ctx);
          if(!learnToken){ this.postState(ctx,{status:'No token set. Paste your Groq key first.'}); return; }
          this.postState(ctx,{scanning:true,status:'Groq is reviewing naming patterns...'});
          try{
            const existing=getAllCriticalKeywords(ctx);
            const result=await runGroqKeywordSuggestion(learnEditor.document,existing,outputChannel,learnToken);
            const text=learnEditor.document.getText();
            const suggested=[...new Set((result.keywords||[])
              .map(item=>({ name: normalizeKeyword(item?.name || item), evidence: String(item?.evidence || ''), reason: String(item?.reason || '') }))
              .filter(item=>isSensitiveKeywordName(item.name))
              .filter(item=>keywordAppearsInText(item.name,text))
              .filter(item=>!item.evidence || item.evidence.includes(item.name))
              .map(item=>item.name))]
              .filter(k=>!existing.includes(k));
            if(suggested.length===0){
              this.postState(ctx,{scanning:false,status:'Groq did not suggest new keywords.'});
              break;
            }
            await saveLearnedKeywords(ctx,[...getLearnedKeywords(ctx),...suggested]);
            regexScan(learnEditor.document);
            updateStatusBar();
            codeLensProvider?.refresh();
            this.postState(ctx,{scanning:false,lastScan:new Date().toLocaleTimeString(),status:`Learned ${suggested.length} keyword(s): ${suggested.join(', ')}`});
          } catch(err){
            outputChannel.appendLine(`Groq keyword learning error: ${err.message}`);
            this.postState(ctx,{scanning:false,status:`Groq keyword learning failed: ${err.message}`});
            vscode.window.showErrorMessage(`CodeGuard keyword learning failed: ${err.message}`);
          }
          break;

        case 'scanNow':
          const ed=vscode.window.activeTextEditor;
          if(!ed){ this.postState(ctx,{status:'Open a file first.'}); return; }
          if(!isCodeGuardEnabled(ctx)){ this.postState(ctx,{status:'CodeGuard is off.'}); return; }
          regexScan(ed.document);
          updateStatusBar();
          this.postState(ctx,{});
          break;

        case 'useGroq':
          const groqEditor=vscode.window.activeTextEditor;
          if(!groqEditor){ this.postState(ctx,{status:'Open a file first.'}); return; }
          if(!isCodeGuardEnabled(ctx)){ this.postState(ctx,{status:'CodeGuard is off.'}); return; }
          const token=await getToken(ctx);
          if(!token){ this.postState(ctx,{status:'No token set. Paste your Groq key first.'}); return; }
          await setAiEnabled(ctx,true);
          this.postState(ctx,{});
          queueAiScan(groqEditor.document,ctx);
          break;

        case 'showReport':
          vscode.commands.executeCommand('codeguard.showReport');
          break;

        case 'ready':
          this.postState(ctx,{});
          break;
      }
    });
  }

  async postState(ctx, extra={}){
    if(!this._view) return;
    const enabled  = isCodeGuardEnabled(ctx);
    const token    = await getToken(ctx);
    const aiOn     = isAiEnabled(ctx);
    const counts   = issueLog.reduce((a,i)=>{ a[i.severity]=(a[i.severity]||0)+1; return a; },{});
    const aiCount  = issueLog.filter(i=>i.source==='ai').length;
    const customKeywords=getCustomKeywords(ctx);
    const learnedKeywords=getLearnedKeywords(ctx);
    this._view.webview.postMessage({
      command:'state',
      enabled,
      hasToken: !!token,
      tokenMasked: token ? token.slice(0,8)+'••••••••••••'+token.slice(-4) : '',
      aiEnabled: aiOn,
      counts,
      aiCount,
      customKeywords,
      learnedKeywords,
      keywordRegex: getVisibleKeywordRegex(),
      activePatternCount: ACTIVE_PATTERN_IDS.size,
      total: issueLog.length,
      ...extra,
    });
  }

  _html(){
    return `<!DOCTYPE html><html><head><meta charset="UTF-8">
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{background:var(--vscode-sideBar-background);color:var(--vscode-foreground);font-family:var(--vscode-font-family);font-size:12px;padding:0}

  .section{padding:12px 14px;border-bottom:1px solid var(--vscode-sideBarSectionHeader-border,#ffffff15)}
  .section-title{font-size:10px;letter-spacing:1.5px;text-transform:uppercase;color:var(--vscode-sideBarSectionHeader-foreground,#bbb);margin-bottom:10px;display:flex;align-items:center;gap:6px}

  /* Toggle */
  .toggle-row{display:flex;align-items:center;justify-content:space-between;gap:8px}
  .toggle-label{color:var(--vscode-foreground);font-size:12px;flex:1}
  .toggle-wrap{position:relative;width:42px;height:22px;flex-shrink:0}
  .toggle-wrap input{opacity:0;width:0;height:0;position:absolute}
  .slider{position:absolute;inset:0;border-radius:22px;background:#444;cursor:pointer;transition:.25s}
  .slider:before{content:'';position:absolute;width:16px;height:16px;left:3px;top:3px;border-radius:50%;background:#888;transition:.25s}
  input:checked+.slider{background:#a855f7}
  input:checked+.slider:before{transform:translateX(20px);background:#fff}

  /* Token area */
  .token-box{background:var(--vscode-input-background);border:1px solid var(--vscode-input-border,#444);border-radius:6px;overflow:hidden;margin-bottom:8px}
  .token-set{display:flex;align-items:center;gap:8px;padding:8px 10px}
  .token-mask{font-family:monospace;font-size:11px;color:#a855f7;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .token-input-row{display:flex;flex-direction:column;gap:6px;padding:10px}
  input[type=password],input[type=text]{width:100%;background:transparent;border:none;outline:none;color:var(--vscode-input-foreground);font-family:monospace;font-size:11px;padding:0}
  input[type=password]::placeholder,input[type=text]::placeholder{color:#555}

  /* Buttons */
  .btn{display:inline-flex;align-items:center;justify-content:center;gap:5px;border:none;border-radius:4px;padding:5px 10px;font-size:11px;cursor:pointer;font-family:var(--vscode-font-family);transition:.15s;white-space:nowrap}
  .btn-primary{background:#a855f7;color:#fff}
  .btn-primary:hover{background:#9333ea}
  .btn-ghost{background:transparent;color:var(--vscode-foreground);border:1px solid #444}
  .btn-ghost:hover{background:#ffffff10}
  .btn-danger{background:transparent;color:#ff6b6b;border:1px solid #7a1a1a}
  .btn-danger:hover{background:#2a0a0a}
  .btn-sm{padding:3px 8px;font-size:10px}
  .btn-full{width:100%}
  .btn-row{display:flex;gap:6px}
  .keyword-list{display:flex;flex-direction:column;gap:6px;margin-top:8px}
  .keyword-item{display:flex;align-items:center;justify-content:space-between;gap:6px;background:var(--vscode-editor-background);border:1px solid #ffffff12;border-radius:4px;padding:5px 7px}
  .keyword-name{font-family:monospace;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .regex-box{font-family:monospace;font-size:10px;line-height:1.4;color:#c9c9c9;background:var(--vscode-editor-background);border:1px solid #ffffff12;border-radius:4px;padding:7px;margin-top:8px;word-break:break-all}

  /* Stats grid */
  .grid{display:grid;grid-template-columns:1fr 1fr;gap:6px}
  .stat-box{background:var(--vscode-editor-background);border-radius:6px;padding:8px;text-align:center;border:1px solid #ffffff08}
  .stat-num{font-size:20px;font-weight:700;line-height:1;font-family:monospace}
  .stat-lbl{font-size:9px;letter-spacing:1px;color:#666;margin-top:3px;text-transform:uppercase}

  /* Status */
  .status{font-size:11px;color:#888;padding:8px 0 0;min-height:20px;font-style:italic;transition:.2s}
  .status.ok{color:#00e676}.status.err{color:#ff6b6b}.status.warn{color:#f5c400}

  /* Scanning indicator */
  .scanning-row{display:flex;align-items:center;gap:8px;padding:8px 14px;background:#1a0d2e;border-bottom:1px solid #a855f720}
  @keyframes pulse{0%,100%{opacity:1}50%{opacity:.4}}
  .pulse-dot{width:7px;height:7px;border-radius:50%;background:#a855f7;animation:pulse 1.2s ease infinite;flex-shrink:0}
  .scanning-text{color:#a855f7;font-size:11px;font-style:italic}

  .hidden{display:none!important}
</style>
</head>
<body>

<!-- Scanning indicator -->
<div class="scanning-row hidden" id="scanningBanner">
  <div class="pulse-dot"></div>
  <span class="scanning-text">Groq AI scanning…</span>
</div>

<!-- Master Toggle -->
<div class="section">
  <div class="section-title">CodeGuard</div>
  <div class="toggle-row">
    <span class="toggle-label" id="enabledLabel">Loading...</span>
    <label class="toggle-wrap">
      <input type="checkbox" id="enabledToggle">
      <span class="slider"></span>
    </label>
  </div>
  <div class="status">Regex runs locally while this is on. Groq only runs when you click Use Groq.</div>
</div>
<!-- AI Toggle -->

<!-- Custom Keywords -->
<div class="section">
  <div class="section-title">Critical keywords</div>
  <div class="token-box">
    <div class="token-input-row">
      <input type="text" id="keywordInput" placeholder="clientSecret, prodToken, privateKey" autocomplete="off" spellcheck="false">
      <div class="btn-row">
        <button class="btn btn-primary btn-sm" style="flex:1" id="addKeywordBtn">Add keyword</button>
        <button class="btn btn-ghost btn-sm" style="flex:1" id="learnKeywordsBtn">Improve with Groq</button>
      </div>
      <button class="btn btn-danger btn-sm btn-full" id="clearLearnedBtn">Clear learned</button>
    </div>
  </div>
  <div class="keyword-list" id="keywordList"></div>
  <div class="regex-box" id="keywordRegex"></div>
  <div class="status">Custom keywords only mark when they look like real assigned secrets.</div>
</div>

<!-- AI Toggle -->
<div class="section">
  <div class="section-title">Groq</div>
  <div class="toggle-row">
    <span class="toggle-label" id="toggleLabel">Loading…</span>
    <label class="toggle-wrap">
      <input type="checkbox" id="aiToggle">
      <span class="slider"></span>
    </label>
  </div>
  <div class="status" id="toggleStatus"></div>
</div>

<!-- Groq Token -->
<div class="section">
  <div class="section-title">Groq API Token</div>

  <!-- Token is SET -->
  <div id="tokenSetView" class="hidden">
    <div class="token-box">
      <div class="token-set">
        <span class="token-mask" id="tokenMask"></span>
        <button class="btn btn-danger btn-sm" id="deleteBtn">Delete</button>
      </div>
    </div>
    <button class="btn btn-ghost btn-full btn-sm" id="replaceBtn">Replace token</button>
  </div>

  <!-- Token is NOT SET (or replacing) -->
  <div id="tokenInputView">
    <div class="token-box">
      <div class="token-input-row">
        <input type="password" id="tokenInput" placeholder="Paste Groq token here…" autocomplete="off" spellcheck="false">
        <div class="btn-row">
          <button class="btn btn-primary" style="flex:1" id="saveBtn">Save token</button>
          <button class="btn btn-ghost btn-sm" id="toggleVisBtn" title="Show/hide">Show</button>
        </div>
      </div>
    </div>
    <div style="color:#666;font-size:10px;line-height:1.5">
      Get a free key at <a href="https://console.groq.com" style="color:#a855f7">console.groq.com</a>.<br>
      Stored securely — never written to disk in plain text.
    </div>
  </div>
</div>

<!-- Stats -->
<div class="section">
  <div class="section-title">Session findings</div>
  <div class="grid">
    <div class="stat-box"><div class="stat-num" style="color:#ff3b3b" id="cntCrit">0</div><div class="stat-lbl">Critical</div></div>
    <div class="stat-box"><div class="stat-num" style="color:#ff8c00" id="cntHigh">0</div><div class="stat-lbl">High</div></div>
    <div class="stat-box"><div class="stat-num" style="color:#f5c400" id="cntMed">0</div><div class="stat-lbl">Medium</div></div>
    <div class="stat-box"><div class="stat-num" style="color:#a855f7" id="cntAI">0</div><div class="stat-lbl">AI finds</div></div>
  </div>
  <div style="margin-top:8px;display:flex;gap:6px">
    <button class="btn btn-primary btn-sm" style="flex:1" id="reportBtn">View report</button>
    <button class="btn btn-ghost btn-sm" style="flex:1" id="scanNowBtn">Scan regex</button>
    <button class="btn btn-primary btn-sm" style="flex:1" id="useGroqBtn">Use Groq</button>
  </div>
  <div class="status" id="lastScan"></div>
</div>

<script>
  const vscode = acquireVsCodeApi();
  let state    = {};

  // ── Render ─────────────────────────────────────────────────────────────────
  function render(s){
    state = s;
    document.getElementById('enabledToggle').checked = s.enabled !== false;
    document.getElementById('enabledLabel').textContent = s.enabled === false ? 'OFF - no scanning' : 'ON - live regex scanning';

    // Toggle
    document.getElementById('aiToggle').checked = !!s.aiEnabled;
    document.getElementById('toggleLabel').textContent = s.aiEnabled ? 'ON - only when you click Use Groq' : 'OFF - regex still runs live';

    // Token views
    const hasToken = !!s.hasToken;
    document.getElementById('tokenSetView').classList.toggle('hidden',  !hasToken || replacing);
    document.getElementById('tokenInputView').classList.toggle('hidden', hasToken && !replacing);
    if(hasToken) document.getElementById('tokenMask').textContent = s.tokenMask || '••••••••••••';

    document.getElementById('keywordRegex').textContent = 'Keyword regex: ' + (s.keywordRegex || '');
    const keywordList = document.getElementById('keywordList');
    keywordList.innerHTML = '';
    const learned = new Set(s.learnedKeywords || []);
    [...new Set([...(s.customKeywords || []), ...(s.learnedKeywords || [])])].forEach(keyword=>{
      const row = document.createElement('div');
      row.className = 'keyword-item';
      const name = document.createElement('span');
      name.className = 'keyword-name';
      name.textContent = learned.has(keyword) ? keyword + ' (learned)' : keyword;
      const btn = document.createElement('button');
      btn.className = 'btn btn-danger btn-sm';
      btn.textContent = 'Remove';
      btn.addEventListener('click', ()=>vscode.postMessage({command:'removeKeyword', keyword}));
      row.appendChild(name);
      row.appendChild(btn);
      keywordList.appendChild(row);
    });

    // Scanning banner
    document.getElementById('scanningBanner').classList.toggle('hidden', !s.scanning);

    // Stats
    const c = s.counts || {};
    document.getElementById('cntCrit').textContent = c.CRITICAL || 0;
    document.getElementById('cntHigh').textContent = c.HIGH     || 0;
    document.getElementById('cntMed').textContent  = c.MEDIUM   || 0;
    document.getElementById('cntAI').textContent   = s.aiCount  || 0;

    // Status messages
    if(s.status){
      const el = document.getElementById('toggleStatus');
      el.textContent = s.status;
      el.className = 'status' + (/saved|enabled|on/i.test(s.status) ? ' ok' : /empty|error|failed|off/i.test(s.status) ? ' err' : ' warn');
    }
    if(s.lastScan){
      document.getElementById('lastScan').textContent = 'Last Groq scan: ' + s.lastScan;
    }
  }

  // ── Events ─────────────────────────────────────────────────────────────────
  let replacing = false;

  document.getElementById('enabledToggle').addEventListener('change', ()=>{
    vscode.postMessage({ command:'toggleCodeGuard' });
  });

  document.getElementById('aiToggle').addEventListener('change', ()=>{
    vscode.postMessage({ command:'toggleAI' });
  });

  document.getElementById('addKeywordBtn').addEventListener('click', ()=>{
    const input = document.getElementById('keywordInput');
    const keyword = input.value.trim();
    if(!keyword){ document.getElementById('toggleStatus').textContent='Enter a keyword first.'; return; }
    vscode.postMessage({ command:'addKeyword', keyword });
    input.value = '';
  });

  document.getElementById('keywordInput').addEventListener('keydown', e=>{
    if(e.key==='Enter') document.getElementById('addKeywordBtn').click();
  });

  document.getElementById('learnKeywordsBtn').addEventListener('click', ()=>{
    vscode.postMessage({ command:'learnKeywordsWithGroq' });
  });

  document.getElementById('clearLearnedBtn').addEventListener('click', ()=>{
    vscode.postMessage({ command:'clearLearnedKeywords' });
  });

  document.getElementById('saveBtn').addEventListener('click', ()=>{
    const val = document.getElementById('tokenInput').value.trim();
    if(!val){ document.getElementById('toggleStatus').textContent='Token cannot be empty.'; return; }
    replacing = false;
    vscode.postMessage({ command:'saveToken', token:val });
    document.getElementById('tokenInput').value='';
  });

  document.getElementById('deleteBtn').addEventListener('click', ()=>{
    replacing = false;
    vscode.postMessage({ command:'deleteToken' });
  });

  document.getElementById('replaceBtn').addEventListener('click', ()=>{
    replacing = true;
    render(state);
    document.getElementById('tokenInput').focus();
  });

  document.getElementById('toggleVisBtn').addEventListener('click', ()=>{
    const inp = document.getElementById('tokenInput');
    inp.type = inp.type === 'password' ? 'text' : 'password';
  });

  document.getElementById('tokenInput').addEventListener('keydown', e=>{
    if(e.key==='Enter') document.getElementById('saveBtn').click();
  });

  document.getElementById('scanNowBtn').addEventListener('click', ()=>{ vscode.postMessage({command:'scanNow'}); });
  document.getElementById('useGroqBtn').addEventListener('click', ()=>{ vscode.postMessage({command:'useGroq'}); });
  document.getElementById('reportBtn').addEventListener('click',  ()=>{ vscode.postMessage({command:'showReport'}); });

  // ── Messages from extension ────────────────────────────────────────────────
  window.addEventListener('message', e=>{
    const msg = e.data;
    if(msg.command==='state') render(msg);
  });

  // Ready
  vscode.postMessage({command:'ready'});
</script>
</body></html>`;
  }
}

// ─── Report webview ───────────────────────────────────────────────────────────
function showReport(){
  const panel=vscode.window.createWebviewPanel('codeguardReport','CodeGuard Report',vscode.ViewColumn.Active,{enableScripts:true});
  const esc=s=>String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  const SEV={CRITICAL:'#ff3b3b',HIGH:'#ff8c00',MEDIUM:'#f5c400',LOW:'#4db8ff',INFO:'#888'};
  const sorted=[...issueLog].sort((a,b)=>{const o={CRITICAL:0,HIGH:1,MEDIUM:2,LOW:3,INFO:4};return(o[a.severity]??9)-(o[b.severity]??9);});
  const counts=sorted.reduce((a,i)=>{a[i.severity]=(a[i.severity]||0)+1;return a;},{});
  const score=Math.max(0,100-(counts.CRITICAL||0)*25-(counts.HIGH||0)*10-(counts.MEDIUM||0)*3);
  panel.webview.onDidReceiveMessage(async msg=>{
    if(msg.command!=='openFinding') return;
    const item=sorted[msg.index];
    if(item) await openReportFinding(item);
  });
  const cards=sorted.map((i,idx)=>`
    <div class="card" style="border-left-color:${SEV[i.severity]||'#888'}">
      <div class="head">
        <span class="badge" style="background:${SEV[i.severity]||'#888'}">${esc(i.severity)}</span>
        ${i.source==='ai'?'<span class="tag ai">Groq AI</span>':'<span class="tag rx">Regex</span>'}
        <strong>${esc(i.name)}</strong>
        <button class="loc" data-index="${idx}" title="Open this line">${esc(i.file)}${i.line?`:${i.line}`:''}</button>
        ${i.cwe?`<a class="cwe" href="https://cwe.mitre.org/data/definitions/${esc(i.cwe.replace('CWE-',''))}.html" target="_blank">${esc(i.cwe)}</a>`:''}
        ${i.confidence?`<span class="conf">conf:${esc(i.confidence)}</span>`:''}
      </div>
      <p>${esc(i.message)}</p>
      ${i.snippet?`<div class="block"><span class="lbl">Code</span><code>${esc(i.snippet)}</code></div>`:''}
      ${i.fix?`<div class="block fix"><span class="lbl">Fix</span>${esc(i.fix)}</div>`:''}
    </div>`).join('');
  panel.webview.html=`<!DOCTYPE html><html><head><meta charset="UTF-8"><style>
*{box-sizing:border-box;margin:0;padding:0}body{background:#0d0d0d;color:#d4d4d4;font-family:'Fira Code',Consolas,monospace;font-size:13px;padding:20px}
h1{color:#00e676;font-size:18px;margin-bottom:4px}.sub{color:#555;font-size:11px;letter-spacing:1px;margin-bottom:24px}
.stats{display:flex;gap:12px;flex-wrap:wrap;margin-bottom:24px}.stat{background:#141414;border:1px solid #222;border-radius:8px;padding:12px 18px;text-align:center}
.stat-n{font-size:26px;font-weight:700;line-height:1}.stat-l{color:#555;font-size:10px;letter-spacing:1px;margin-top:4px}
.card{background:#111;border-radius:8px;padding:14px;margin-bottom:10px;border-left:3px solid #333}
.head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px}
.badge{font-size:10px;font-weight:700;padding:2px 7px;border-radius:3px;color:#000}.tag{font-size:10px;padding:2px 6px;border-radius:3px}
.ai{background:#2d1b69;color:#a855f7}.rx{background:#1a1a2e;color:#555}.loc{background:transparent;border:1px solid #333;border-radius:3px;color:#8ab4ff;cursor:pointer;font-family:inherit;font-size:11px;padding:1px 6px}
.loc:hover{border-color:#8ab4ff;color:#c9dcff}
.cwe{color:#555;font-size:10px;text-decoration:none;border:1px solid #333;padding:1px 6px;border-radius:3px}.conf{color:#444;font-size:10px;font-style:italic}
p{color:#999;font-size:12px;line-height:1.6;margin-bottom:8px;font-family:Georgia,serif}
.block{background:#0a0a0a;border-radius:5px;padding:8px 12px;margin-bottom:6px;font-size:12px}
.lbl{font-size:9px;color:#444;letter-spacing:1px;text-transform:uppercase;display:block;margin-bottom:4px}
code{color:#ff6b6b;word-break:break-all}.fix{color:#00e676}.empty{color:#333;text-align:center;padding:60px;font-size:14px}
</style></head><body>
<h1>CodeGuard Security Report</h1><div class="sub">Generated ${new Date().toLocaleString()}</div>
<div class="stats">
  <div class="stat"><div class="stat-n" style="color:#00e676">${score}</div><div class="stat-l">SCORE</div></div>
  <div class="stat"><div class="stat-n" style="color:#ff3b3b">${counts.CRITICAL||0}</div><div class="stat-l">CRITICAL</div></div>
  <div class="stat"><div class="stat-n" style="color:#ff8c00">${counts.HIGH||0}</div><div class="stat-l">HIGH</div></div>
  <div class="stat"><div class="stat-n" style="color:#f5c400">${counts.MEDIUM||0}</div><div class="stat-l">MEDIUM</div></div>
  <div class="stat"><div class="stat-n" style="color:#4db8ff">${counts.LOW||0}</div><div class="stat-l">LOW</div></div>
  <div class="stat"><div class="stat-n" style="color:#a855f7">${sorted.filter(i=>i.source==='ai').length}</div><div class="stat-l">AI FINDS</div></div>
</div>
${sorted.length===0?'<div class="empty">No security issues found</div>':cards}
<script>
const vscode = acquireVsCodeApi();
document.querySelectorAll('.loc').forEach(button=>{
  button.addEventListener('click',()=>vscode.postMessage({command:'openFinding',index:Number(button.dataset.index)}));
});
</script>
</body></html>`;
}

// ─── Activate ─────────────────────────────────────────────────────────────────
async function openReportFinding(item){
  const folders=vscode.workspace.workspaceFolders || [];
  if(!item?.file || folders.length===0){
    vscode.window.showWarningMessage('CodeGuard: no workspace file found for this report item.');
    return;
  }
  for(const folder of folders){
    const uri=vscode.Uri.joinPath(folder.uri,...String(item.file).split(/[\\/]+/));
    try{
      await vscode.workspace.fs.stat(uri);
      const document=await vscode.workspace.openTextDocument(uri);
      const editor=await vscode.window.showTextDocument(document,{viewColumn:vscode.ViewColumn.Active,preview:false});
      const lineIndex=Math.max(0,Math.min((item.line||1)-1,document.lineCount-1));
      const range=document.lineAt(lineIndex).range;
      editor.selection=new vscode.Selection(range.start,range.end);
      editor.revealRange(range,vscode.TextEditorRevealType.InCenter);
      return;
    } catch {
      // Try the next workspace folder.
    }
  }
  vscode.window.showWarningMessage(`CodeGuard: could not open ${item.file}.`);
}

function showGroqLineResult(document, line, result){
  const panel=vscode.window.createWebviewPanel('codeguardGroqLine','CodeGuard Groq Line Analysis',vscode.ViewColumn.Beside,{enableScripts:true});
  const esc=s=>String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  const rel=vscode.workspace.asRelativePath(document.uri);
  const issues=result?.issues || [];
  const verdict=issues.length===0?'Likely safe / false positive':'Potentially dangerous';
  const fixPayloads=[];
  const cards=issues.map((i,idx)=>{
    const canApply=i.canAutoApply===true && typeof i.replacement==='string' && i.replacement.length>0 && !i.replacement.includes('\n');
    if(canApply) fixPayloads[idx]=i.replacement;
    return `
    <div class="card">
      <div class="sev">${esc(String(i.severity || 'info').toUpperCase())}</div>
      <h2>${esc(i.title)}</h2>
      <p>${esc(i.description)}</p>
      ${i.snippet?`<pre>${esc(i.snippet)}</pre>`:''}
      ${i.fix?`<div class="fix">${esc(i.fix)}</div>`:''}
      ${canApply?`<button class="apply" data-fix="${idx}">Apply fix</button>`:''}
    </div>`;
  }).join('');
  panel.webview.onDidReceiveMessage(async msg=>{
    if(msg.command!=='applyFix') return;
    const replacement=fixPayloads[msg.fixIndex];
    if(typeof replacement!=='string') return;
    await applyGroqLineFix(document.uri,line,replacement);
    panel.dispose();
  });
  panel.webview.html=`<!DOCTYPE html><html><head><meta charset="UTF-8"><style>
body{background:#0d0d0d;color:#d4d4d4;font-family:Consolas,monospace;padding:20px}
h1{font-size:18px;color:#a855f7;margin:0 0 6px}.meta{color:#777;margin-bottom:16px}.verdict{font-size:14px;margin:14px 0;padding:10px;border-left:3px solid #a855f7;background:#151018}
.card{background:#111;border-left:3px solid #ff3b3b;margin:10px 0;padding:12px}.sev{font-size:11px;color:#ff6b6b;font-weight:bold}h2{font-size:15px;margin:4px 0 8px}
p{color:#bbb;line-height:1.5}pre{white-space:pre-wrap;background:#080808;color:#ff9b9b;padding:10px}.fix{color:#00e676;background:#071207;padding:10px;margin-top:8px}
.apply{background:#a855f7;color:white;border:0;border-radius:4px;padding:6px 10px;margin-top:8px;cursor:pointer;font-family:Consolas,monospace}
</style></head><body>
<h1>Groq marked-line analysis</h1>
<div class="meta">${esc(rel)}:${line}</div>
<div class="verdict">${esc(verdict)} - ${esc(result?.summary || '')}</div>
${issues.length?cards:'<p>No concrete issue returned for this marked line.</p>'}
<script>
const vscode = acquireVsCodeApi();
document.querySelectorAll('.apply').forEach(button=>{
  button.addEventListener('click',()=>vscode.postMessage({command:'applyFix',fixIndex:Number(button.dataset.fix)}));
});
</script>
</body></html>`;
}

async function applyGroqLineFix(uri,line,replacement){
  const document=await vscode.workspace.openTextDocument(uri);
  const editor=await vscode.window.showTextDocument(document);
  const lineIndex=Math.max(0,Math.min(line-1,document.lineCount-1));
  const range=document.lineAt(lineIndex).range;
  const ok=await editor.edit(edit=>edit.replace(range,replacement));
  if(!ok){
    vscode.window.showErrorMessage('CodeGuard: could not apply Groq fix.');
    return;
  }
  resolvedFindings=[...resolvedFindings].reduce((set,fingerprint)=>{
    const parts=fingerprint.split('|');
    if(!(parts[0]===vscode.workspace.asRelativePath(uri)&&Number(parts[1])===line)) set.add(fingerprint);
    return set;
  },new Set());
  await persistResolvedFindings();
  regexScan(document);
  updateStatusBar();
  codeLensProvider?.refresh();
  panelProvider?.postState(extensionContext,{status:'Applied Groq fix.'});
}

async function resolveFindingCommand(uri, range, message, source){
  const document=await vscode.workspace.openTextDocument(uri);
  const diagnostic={range:new vscode.Range(range.start.line,range.start.character,range.end.line,range.end.character),message,source};
  const fingerprint=diagnosticFingerprint(document,diagnostic);
  resolvedFindings.add(fingerprint);
  await persistResolvedFindings();
  issueLog=issueLog.filter(i=>i.fingerprint!==fingerprint);
  if(source==='CodeGuard AI (Groq)'){
    const remaining=(aiDiagnosticCollection.get(uri)||[]).filter(d=>diagnosticFingerprint(document,d)!==fingerprint);
    aiDiagnosticCollection.set(uri,remaining);
    clearDecos(uri,aiDecorationTypes);
  }
  regexScan(document);
  updateStatusBar();
  panelProvider?.postState(extensionContext,{status:'Finding marked safe.'});
  codeLensProvider?.refresh();
}

async function resolveLineFindingsCommand(uri, line){
  const document=await vscode.workspace.openTextDocument(uri);
  let diagnostics=[
    ...(diagnosticCollection.get(uri)||[]),
    ...(aiDiagnosticCollection.get(uri)||[]),
  ].filter(d=>d.range.start.line===line&&(d.source==='CodeGuard'||d.source==='CodeGuard AI (Groq)'));

  if(diagnostics.length===0){
    regexScan(document);
    diagnostics=[
      ...(diagnosticCollection.get(uri)||[]),
      ...(aiDiagnosticCollection.get(uri)||[]),
    ].filter(d=>d.range.start.line===line&&(d.source==='CodeGuard'||d.source==='CodeGuard AI (Groq)'));
    if(diagnostics.length===0){
      vscode.window.showInformationMessage('CodeGuard: no finding on this line.');
      codeLensProvider?.refresh();
      return;
    }
  }

  for(const diagnostic of diagnostics){
    resolvedFindings.add(diagnosticFingerprint(document,diagnostic));
  }
  await persistResolvedFindings();
  regexScan(document);
  const remainingAi=(aiDiagnosticCollection.get(uri)||[]).filter(d=>!resolvedFindings.has(diagnosticFingerprint(document,d)));
  aiDiagnosticCollection.set(uri,remainingAi);
  updateStatusBar();
  panelProvider?.postState(extensionContext,{status:'Finding marked safe.'});
  codeLensProvider?.refresh();
}

async function toggleLineSafetyCommand(uri, line){
  const document=await vscode.workspace.openTextDocument(uri);
  const rel=vscode.workspace.asRelativePath(uri);
  const prefix=`${rel}|${line + 1}|`;
  const resolvedOnLine=[...resolvedFindings].filter(f=>f.startsWith(prefix));

  if(resolvedOnLine.length>0){
    for(const fingerprint of resolvedOnLine) resolvedFindings.delete(fingerprint);
    await persistResolvedFindings();
    const learned=await learnKeyword(extensionContext,extractAssignmentName(document.lineAt(line).text));
    regexScan(document);
    updateStatusBar();
    panelProvider?.postState(extensionContext,{status:learned?'Line marked dangerous again. Learned this variable name.':'Line marked dangerous again.'});
    codeLensProvider?.refresh();
    return;
  }

  await resolveLineFindingsCommand(uri,line);
}

async function analyzeMarkedLineCommand(uri, range, message){
  if(!extensionContext) return;
  const token=await getToken(extensionContext);
  if(!token){
    vscode.window.showWarningMessage('CodeGuard: add a Groq API key before analyzing the marked line.');
    return;
  }
  const document=await vscode.workspace.openTextDocument(uri);
  const line=range.start.line+1;
  panelProvider?.postState(extensionContext,{scanning:true,status:'Groq is analyzing the marked line...'});
  try{
    const result=await runGroqLineScan(document,line,message,outputChannel,token);
    showGroqLineResult(document,line,result);
    if(result?.issues?.length){
      vscode.window.showWarningMessage(`Groq found ${result.issues.length} possible issue(s) on line ${line}.`, 'View Output')
        .then(c=>{ if(c) outputChannel.show(); });
    } else {
      vscode.window.showInformationMessage(`Groq did not find a concrete issue on line ${line}.`);
    }
  } catch(err){
    vscode.window.showErrorMessage(`CodeGuard Groq analysis failed: ${err.message}`);
    outputChannel.appendLine(`Groq marked-line error: ${err.message}`);
  } finally {
    panelProvider?.postState(extensionContext,{scanning:false,lastScan:new Date().toLocaleTimeString()});
  }
}

class CodeGuardActionProvider {
  provideCodeActions(document, range, context){
    const diagnostics=context.diagnostics.filter(d=>d.source==='CodeGuard'||d.source==='CodeGuard AI (Groq)');
    return diagnostics.map(diagnostic=>{
      const resolve=new vscode.CodeAction('CodeGuard: Resolve finding', vscode.CodeActionKind.QuickFix);
      resolve.command={command:'codeguard.resolveFinding',title:'Resolve finding',arguments:[document.uri,diagnostic.range,diagnostic.message,diagnostic.source]};
      resolve.diagnostics=[diagnostic];
      resolve.isPreferred=true;

      const analyze=new vscode.CodeAction('CodeGuard: Analyze marked line with Groq', vscode.CodeActionKind.QuickFix);
      analyze.command={command:'codeguard.analyzeMarkedLine',title:'Analyze marked line with Groq',arguments:[document.uri,diagnostic.range,diagnostic.message]};
      analyze.diagnostics=[diagnostic];
      return [resolve, analyze];
    }).flat();
  }
}

class CodeGuardCodeLensProvider {
  constructor(){
    this._onDidChangeCodeLenses = new vscode.EventEmitter();
    this.onDidChangeCodeLenses = this._onDidChangeCodeLenses.event;
  }

  refresh(){
    this._onDidChangeCodeLenses.fire();
  }

  provideCodeLenses(document){
    const uri=document.uri;
    const rel=vscode.workspace.asRelativePath(uri);
    const diagnostics=[
      ...(diagnosticCollection.get(uri)||[]),
      ...(aiDiagnosticCollection.get(uri)||[]),
    ].filter(d=>d.source==='CodeGuard'||d.source==='CodeGuard AI (Groq)');

    const byLine=new Map();
    for(const diagnostic of diagnostics){
      const line=diagnostic.range.start.line;
      if(!byLine.has(line)) byLine.set(line, []);
      byLine.get(line).push(diagnostic);
    }

    const lenses=[];
    for(const [line, items] of byLine){
      const range=new vscode.Range(line,0,line,0);
      lenses.push(new vscode.CodeLens(range,{
        title:'$(check)',
        command:'codeguard.toggleLineSafety',
        arguments:[uri,line],
      }));
      lenses.push(new vscode.CodeLens(range,{
        title:'Analyze with Groq',
        command:'codeguard.analyzeMarkedLine',
        arguments:[uri,items[0].range,items[0].message],
      }));
    }
    for(const fingerprint of resolvedFindings){
      const parts=fingerprint.split('|');
      if(parts[0]!==rel) continue;
      const line=Number(parts[1])-1;
      if(!Number.isInteger(line)||line<0||byLine.has(line)) continue;
      const range=new vscode.Range(line,0,line,0);
      lenses.push(new vscode.CodeLens(range,{
        title:'$(x)',
        command:'codeguard.toggleLineSafety',
        arguments:[uri,line],
      }));
    }
    return lenses;
  }
}

function activate(context){
  extensionContext = context;
  resolvedFindings = new Set(context.globalState.get('codeguard.resolvedFindings', []));
  diagnosticCollection   = vscode.languages.createDiagnosticCollection('codeguard');
  aiDiagnosticCollection = vscode.languages.createDiagnosticCollection('codeguard-ai');
  context.subscriptions.push(diagnosticCollection, aiDiagnosticCollection);

  outputChannel = vscode.window.createOutputChannel('CodeGuard');
  context.subscriptions.push(outputChannel);

  buildDecorationTypes();
  for(const dt of [...Object.values(decorationTypes),...Object.values(aiDecorationTypes)]) context.subscriptions.push(dt);

  // Status bar
  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBarItem.command = 'codeguard.showReport';
  statusBarItem.tooltip = 'CodeGuard — click to view report';
  context.subscriptions.push(statusBarItem);

  // Sidebar panel
  panelProvider = new CodeGuardPanelProvider(context);
  codeLensProvider = new CodeGuardCodeLensProvider();
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('codeguard.panel', panelProvider, { webviewOptions:{ retainContextWhenHidden:true } }),
    vscode.languages.registerCodeLensProvider('*', codeLensProvider)
  );

  // Live regex scan while editing
  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument(e=>scheduleRegexScan(e.document, context))
  );

  // On save
  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument(async doc=>{
      if(!isCodeGuardEnabled(context)) return;
      const {newIssues}=regexScan(doc);
      updateStatusBar();
      codeLensProvider?.refresh();
      panelProvider?.postState(context,{});

      if(newIssues.length>0){
        const crit=newIssues.filter(i=>i.severity==='CRITICAL').length;
        vscode.window.showWarningMessage(
          crit>0?`CodeGuard: ${crit} critical secret(s) found`:`CodeGuard: ${newIssues.length} pattern issue(s)`,
          'View Report'
        ).then(c=>{if(c) vscode.commands.executeCommand('codeguard.showReport');});
      }

    })
  );

  // Re-apply decos on tab switch
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(ed=>{if(ed&&isCodeGuardEnabled(context)) regexScan(ed.document); updateStatusBar(); codeLensProvider?.refresh();})
  );

  // Commands
  context.subscriptions.push(
    vscode.languages.registerCodeActionsProvider('*', new CodeGuardActionProvider(), {
      providedCodeActionKinds:[vscode.CodeActionKind.QuickFix]
    }),
    vscode.commands.registerCommand('codeguard.scanAI',async ()=>{
      const ed=vscode.window.activeTextEditor; if(!ed) return;
      if(!isCodeGuardEnabled(context)){
        vscode.window.showInformationMessage('CodeGuard is off.');
        return;
      }
      const token=await getToken(context);
      if(!token){
        vscode.window.showWarningMessage('CodeGuard: add a Groq API key before running Groq.');
        return;
      }
      await setAiEnabled(context,true);
      panelProvider?.postState(context,{});
      queueAiScan(ed.document,context);
    }),
    vscode.commands.registerCommand('codeguard.clearAll',()=>{
      clearVisibleState(); statusBarItem.hide(); panelProvider?.postState(context,{});
    }),
    vscode.commands.registerCommand('codeguard.showReport',()=>showReport()),
    vscode.commands.registerCommand('codeguard.enable',async()=>{
      await setCodeGuardEnabled(context,true);
      if(vscode.window.activeTextEditor) regexScan(vscode.window.activeTextEditor.document);
      updateStatusBar();
      panelProvider?.postState(context,{status:'CodeGuard is on.'});
    }),
    vscode.commands.registerCommand('codeguard.disable',async()=>{
      await setCodeGuardEnabled(context,false);
      clearVisibleState();
      statusBarItem.hide();
      panelProvider?.postState(context,{status:'CodeGuard is off.'});
    }),
    vscode.commands.registerCommand('codeguard.resolveFinding',resolveFindingCommand),
    vscode.commands.registerCommand('codeguard.resolveLineFindings',resolveLineFindingsCommand),
    vscode.commands.registerCommand('codeguard.toggleLineSafety',toggleLineSafetyCommand),
    vscode.commands.registerCommand('codeguard.analyzeMarkedLine',analyzeMarkedLineCommand)
  );

  if(vscode.window.activeTextEditor&&isCodeGuardEnabled(context)){ regexScan(vscode.window.activeTextEditor.document); updateStatusBar(); }

  outputChannel.appendLine('CodeGuard v3 activated - sidebar panel ready');
}

function deactivate(){
  for(const timer of regexScanTimers.values()) clearTimeout(timer);
  regexScanTimers.clear();
  for(const d of [diagnosticCollection,aiDiagnosticCollection,outputChannel,statusBarItem]) d?.dispose();
}

module.exports = {activate,deactivate};
