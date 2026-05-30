// groq.js — Groq LLM integration for CodeGuard
'use strict';

const vscode = require('vscode');

const GROQ_API      = 'https://api.groq.com/openai/v1/chat/completions';
const MAX_FILE_CHARS = 12000;
const MAX_CTX_CHARS  = 3000;
const MAX_CTX_FILES  = 10;

// ─── Build workspace context ──────────────────────────────────────────────────
async function buildWorkspaceContext(currentUri) {
  const cfg = vscode.workspace.getConfiguration('codeguard');
  if (!cfg.get('workspaceContext', true)) return '';

  const maxFiles = cfg.get('maxContextFiles', MAX_CTX_FILES);
  const include  = '**/*.{js,ts,jsx,tsx,py,go,java,rb,php,cs,env,yaml,yml,json,toml,sh}';
  const exclude  = '**/{{node_modules,dist,build,.git,vendor,__pycache__}/**,*.min.js,*.lock,package-lock.json}';
  const files    = await vscode.workspace.findFiles(include, exclude, maxFiles + 1);
  const others   = files.filter(f => f.toString() !== currentUri.toString()).slice(0, maxFiles);

  if (others.length === 0) return '';

  const parts = [];
  for (const uri of others) {
    try {
      const doc  = await vscode.workspace.openTextDocument(uri);
      const rel  = vscode.workspace.asRelativePath(uri);
      const text = doc.getText().slice(0, MAX_CTX_CHARS);
      parts.push(`### ${rel}\n\`\`\`\n${text}\n\`\`\``);
    } catch (_) {}
  }
  return parts.length > 0
    ? `## Other files in this workspace (for context)\n\n${parts.join('\n\n')}`
    : '';
}

// ─── Call Groq API ────────────────────────────────────────────────────────────
async function callGroq(prompt, model, apiKey) {
  const resp = await fetch(GROQ_API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      temperature: 0.1,
      max_tokens: 2048,
      messages: [
        {
          role: 'system',
          content: `You are an expert application security engineer performing a thorough code security audit.
You have full context of the codebase — not just pattern matching, but semantic understanding:
data flow, auth logic, trust boundaries, how secrets are used across files, SQL query construction,
deserialization, crypto usage, session handling, and third-party library misuse.

Return ONLY valid JSON (no markdown fences, no preamble) matching this exact schema:
{
  "summary": "<one sentence overall assessment>",
  "issues": [
    {
      "line": <1-based integer or null>,
      "endLine": <1-based integer or null>,
      "title": "<short vulnerability name>",
      "severity": "<critical|high|medium|low|info>",
      "cwe": "<CWE-NNN or null>",
      "category": "<category string>",
      "description": "<2-3 sentences: what the vulnerability is and what an attacker can do>",
      "snippet": "<the exact vulnerable code, or null>",
      "fix": "<concrete fix as code or explanation>",
      "confidence": "<high|medium|low>"
    }
  ]
}
Sort by severity: critical first. If code looks secure, return empty issues array.`,
        },
        { role: 'user', content: prompt },
      ],
    }),
  });

  if (!resp.ok) throw new Error(`Groq ${resp.status}: ${await resp.text()}`);
  const data = await resp.json();
  const raw  = data.choices?.[0]?.message?.content || '{}';
  return JSON.parse(raw.replace(/```json|```/g, '').trim());
}

// ─── Main entry: called from extension.js with the token already resolved ─────
async function runGroqScan(document, outputChannel, apiKey) {
  const cfg   = vscode.workspace.getConfiguration('codeguard');
  const model = cfg.get('groqModel', 'llama-3.3-70b-versatile');
  const rel   = vscode.workspace.asRelativePath(document.uri);

  const fileText = document.getText().slice(0, MAX_FILE_CHARS);
  const wsCtx    = await buildWorkspaceContext(document.uri);

  const prompt = `## File to audit: ${rel}
Language: ${document.languageId}

\`\`\`
${fileText}
\`\`\`

${wsCtx}

Analyze the file above for security vulnerabilities. Use the workspace context to understand
data flow across files and whether unsafe values propagate into this file.`;

  outputChannel.appendLine(`\n${'─'.repeat(60)}`);
  outputChannel.appendLine(`🤖 Groq AI scan: ${rel}  [${model}]  ${new Date().toLocaleTimeString()}`);
  if (wsCtx) {
    const n = (wsCtx.match(/^### /gm) || []).length;
    outputChannel.appendLine(`   Context: ${n} workspace file(s) included`);
  }
  outputChannel.appendLine(`${'─'.repeat(60)}`);

  return await callGroq(prompt, model, apiKey);
}

async function runGroqLineScan(document, lineNumber, diagnosticMessage, outputChannel, apiKey) {
  const cfg   = vscode.workspace.getConfiguration('codeguard');
  const model = cfg.get('groqModel', 'llama-3.3-70b-versatile');
  const rel   = vscode.workspace.asRelativePath(document.uri);
  const lineIndex = Math.min(Math.max(lineNumber - 1, 0), document.lineCount - 1);
  const start = Math.max(0, lineIndex - 5);
  const end = Math.min(document.lineCount - 1, lineIndex + 5);
  const contextLines = [];

  for (let i = start; i <= end; i++) {
    const marker = i === lineIndex ? '>>' : '  ';
    contextLines.push(`${marker} ${i + 1}: ${document.lineAt(i).text}`);
  }

  const prompt = `## Marked line security review
File: ${rel}
Language: ${document.languageId}
Marked line: ${lineNumber}
Existing CodeGuard finding: ${diagnosticMessage}

Review only whether the marked line is actually dangerous to push to GitHub.
Consider whether it is a real secret/vulnerability, a placeholder, test data, or a false positive.

\`\`\`
${contextLines.join('\n')}
\`\`\`

Return JSON using the standard schema. If it is safe or a false positive, return an empty issues array and say why in summary.`;

  outputChannel.appendLine(`\n${'-'.repeat(60)}`);
  outputChannel.appendLine(`Groq marked-line analysis: ${rel}:${lineNumber} [${model}] ${new Date().toLocaleTimeString()}`);
  outputChannel.appendLine(`${'-'.repeat(60)}`);

  return await callGroq(prompt, model, apiKey);
}

async function runGroqKeywordSuggestion(document, existingKeywords, outputChannel, apiKey) {
  const cfg   = vscode.workspace.getConfiguration('codeguard');
  const model = cfg.get('groqModel', 'llama-3.3-70b-versatile');
  const rel   = vscode.workspace.asRelativePath(document.uri);
  const fileText = document.getText().slice(0, MAX_FILE_CHARS);
  const existing = Array.isArray(existingKeywords) ? existingKeywords : [];

  const prompt = `## Keyword suggestion task
File: ${rel}
Language: ${document.languageId}
Existing critical keywords: ${existing.length ? existing.join(', ') : '(none)'}

Suggest only variable, property, or configuration names from this file that are likely to hold secrets,
tokens, credentials, private keys, passwords, connection strings, or other sensitive values.

Return ONLY valid JSON matching this exact schema:
{
  "keywords": [
    {
      "name": "<identifier that appears in the file>",
      "reason": "<short reason>",
      "evidence": "<short exact surrounding text from the file>"
    }
  ]
}

Rules:
- Do not include generic names like data, request, response, payload, config, file, url, path, or model.
- Do not include names already listed in Existing critical keywords.
- Only include identifiers that appear exactly in the file.
- Prefer a small high-confidence list.

\`\`\`
${fileText}
\`\`\``;

  outputChannel.appendLine(`\n${'-'.repeat(60)}`);
  outputChannel.appendLine(`Groq keyword suggestions: ${rel} [${model}] ${new Date().toLocaleTimeString()}`);
  outputChannel.appendLine(`${'-'.repeat(60)}`);

  const result = await callGroq(prompt, model, apiKey);
  return {
    keywords: Array.isArray(result.keywords) ? result.keywords : [],
  };
}

module.exports = { runGroqScan, runGroqLineScan, runGroqKeywordSuggestion };
