# Security

## Reporting Security Issues

If you discover a security issue in CodeGuard, report it privately to the maintainer before publishing details publicly.

If you publish this extension under your own Marketplace publisher account, replace this section with your preferred security contact.

## Important Notes

- CodeGuard is a developer-assistance tool, not a guarantee that code is safe.
- Regex and LLM checks can produce false positives and false negatives.
- Users should rotate any real credential that was committed or exposed.
- Groq analysis is opt-in, but when used, code may be sent to Groq.

## Recommended Safe Defaults

- Keep Groq disabled unless needed.
- Do not paste real secrets into test files.
- Use environment variables or a secret manager for sensitive values.
- Review generated or learned keywords before relying on them.
