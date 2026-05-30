'use strict';

const assert = require('assert');
const { PATTERNS } = require('../patterns');

function scan(text) {
  const matches = [];
  for (const pattern of PATTERNS) {
    const regex = new RegExp(pattern.regex.source, pattern.regex.flags);
    let match;
    while ((match = regex.exec(text)) !== null) {
      matches.push({ id: pattern.id, severity: pattern.severity, value: match[0] });
      if (match[0].length === 0) regex.lastIndex += 1;
    }
  }
  return matches;
}

const cases = [
  {
    name: 'generic high entropy api key assignment',
    text: 'apiKey = "abc123456789XYZ_TOKEN"',
    expectedId: 'generic-api-key-assignment',
  },
  {
    name: 'generic unquoted long api key assignment',
    text: 'api_key = abc123456789XYZTOKEN',
    expectedId: 'generic-api-key-assignment',
  },
  {
    name: 'environment sourced key is not hardcoded',
    text: 'apiKey = process.env.API_KEY',
    absentId: 'generic-api-key-assignment',
  },
  {
    name: 'existing hardcoded secret rule',
    text: 'private_key = "abcdef123456"',
    expectedId: 'hardcoded-secret',
  },
  {
    name: 'root delete command',
    text: 'sudo rm -rf /',
    expectedId: 'dangerous-root-delete',
  },
  {
    name: 'root permission command',
    text: 'chmod -R 777 /',
    expectedId: 'dangerous-root-permission',
  },
];

for (const testCase of cases) {
  const found = scan(testCase.text);
  if (testCase.expectedId) {
    assert(
      found.some(match => match.id === testCase.expectedId),
      `${testCase.name} did not match ${testCase.expectedId}. Found: ${JSON.stringify(found)}`
    );
  }
  if (testCase.absentId) {
    assert(
      !found.some(match => match.id === testCase.absentId),
      `${testCase.name} unexpectedly matched ${testCase.absentId}. Found: ${JSON.stringify(found)}`
    );
  }
}

console.log(`regex smoke tests passed (${cases.length})`);
