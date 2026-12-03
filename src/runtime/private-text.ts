const privateKey = /-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/gi;
const credential = /\b(?:sk-[\w-]{10,}|gh[pousr]_[\w]{12,}|github_pat_[\w]{20,}|eyJ[\w-]+\.[\w-]+\.[\w-]+|AIza[\w-]{30,}|AKIA[A-Z\d]{16}|xox[a-z]-[\w-]{12,})/gi;
const bearer = /\bBearer\s+([\w.~+/=-]{12,})/gi;

export function redactCredentials(text: string): string {
  return text.replace(privateKey, '[redacted]').replace(bearer, (match, token: string) =>
    token.length >= 24 || /[^a-z]/i.test(token) ? '[redacted]' : match).replace(credential, '[redacted]');
}
