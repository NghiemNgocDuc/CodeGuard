# CodeGuard

CodeGuard is a VS Code security scanner that marks risky code while you type. It combines fast local regex detection, user-defined critical keywords, optional learned keyword profiles, and on-demand Groq analysis.

## Features

- Live local regex scanning without an API key.
- Inline diagnostics, gutter markers, line highlights, Problems panel entries, and a report view.
- One-click safe/dangerous toggle for findings.
- Custom critical keywords for project-specific variable names.
- Optional local learned keyword profile stored on your computer.
- Optional Groq analysis only when you click Groq actions.
- Secure Groq token storage through VS Code SecretStorage.

## What CodeGuard Detects

- Cloud credentials such as AWS, GCP, Azure, and Firebase keys.
- API keys and service tokens such as OpenAI, Anthropic, Stripe, SendGrid, Twilio, Slack, GitHub, and GitLab.
- Private key blocks such as RSA, EC, OpenSSH, DSA, and PGP private keys.
- Database connection strings with embedded credentials.
- Hardcoded passwords, secrets, JWT secrets, and generic API key assignments.
- Common injection risks such as unsafe `eval()` and SQL string concatenation.
- Custom critical keywords that you add in the sidebar.

## Usage

After installing, open any folder in VS Code. CodeGuard activates automatically.

- Use the CodeGuard sidebar to turn the scanner on or off.
- Add custom keywords in the `Critical keywords` section.
- Click `Improve with Groq` to ask Groq for security-sensitive variable names from the active file.
- Click `Use Groq` to run a full-file Groq security analysis.
- Use the editor CodeLens check/X controls to mark a finding safe or dangerous.
- Open `CodeGuard: Show Security Report` from the Command Palette for a summary.

## Groq and Privacy

CodeGuard works without Groq and without any API key.

Groq is only used when you explicitly click a Groq action, such as:

- `Use Groq`
- `Analyze with Groq`
- `Improve with Groq`

When a Groq action is used, the relevant active file content and limited workspace context may be sent to Groq for analysis. Your Groq API token is stored using VS Code SecretStorage and is not written to project files by CodeGuard.

See the included `PRIVACY.md` file for more detail.

## Commands

- `CodeGuard: Run AI Scan Now`
- `CodeGuard: Clear All Issues`
- `CodeGuard: Show Security Report`
- `CodeGuard: Enable Scanner`
- `CodeGuard: Disable Scanner`
- `CodeGuard: Resolve Finding`
- `CodeGuard: Resolve Findings on Current Line`
- `CodeGuard: Toggle Line Safe/Dangerous`
- `CodeGuard: Analyze Marked Line with Groq`

## Development

```powershell
npm install
npm test
npm run package
```

To test locally:

1. Open this folder in VS Code.
2. Press `F5`.
3. In the Extension Development Host window, open a code file and type a risky pattern such as:

```js
const apiKey = "abc123456";
```

## Publishing Checklist

Before publishing to the VS Code Marketplace:

- Change the `publisher` field in `package.json` to your Marketplace publisher ID.
- Confirm the extension name is available.
- Review this README and screenshots if you add them.
- Review `PRIVACY.md`, `SECURITY.md`, and `LICENSE`.
- Run `npm test`.
- Run `npm run package`.
- Install the generated `.vsix` in a clean VS Code profile and test it.

## Limitations

CodeGuard is a warning system, not a security guarantee. Regex and LLM analysis can produce false positives and false negatives. Always review findings before relying on them for production security decisions.
