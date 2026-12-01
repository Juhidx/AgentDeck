import { authentication } from 'vscode';

const signInScopes = ['read:user'];

export async function readEditorGitHubToken(): Promise<string | undefined> {
  for (const scopes of [signInScopes, ['user:email'], []]) {
    const session = await authentication.getSession('github', scopes, { silent: true });
    if (session?.accessToken) return session.accessToken;
  }
}

export async function signInToGitHub(): Promise<void> {
  await authentication.getSession('github', signInScopes, { createIfNone: true });
}
