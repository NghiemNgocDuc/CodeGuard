# Privacy

CodeGuard performs local regex scanning by default. Local regex scanning does not send code outside your machine.

## Data Stored Locally

CodeGuard stores the following in VS Code global state or SecretStorage:

- Groq API token, stored through VS Code SecretStorage.
- Scanner enabled/disabled state.
- Custom critical keywords.
- Learned critical keywords.
- Resolved finding fingerprints.

These values are stored by VS Code on the user's machine according to VS Code's storage behavior.

## Network Access

CodeGuard only sends code to Groq when the user explicitly clicks a Groq feature:

- `Use Groq`
- `Analyze with Groq`
- `Improve with Groq`

Depending on the action, CodeGuard may send:

- The active file content.
- A marked line and nearby context.
- Limited workspace context from related code files.
- Existing custom or learned keyword names.

CodeGuard does not intentionally send stored Groq API tokens anywhere except as the authorization token for Groq API requests.

## User Control

Users can:

- Use CodeGuard without a Groq API key.
- Delete the Groq API key from the sidebar.
- Disable CodeGuard from the sidebar or Command Palette.
- Remove custom or learned keywords.
- Clear learned keywords.

Do not use Groq features on code you are not allowed to send to third-party services.
