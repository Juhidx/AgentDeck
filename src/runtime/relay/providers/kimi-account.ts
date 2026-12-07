import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { relayModelPattern } from '../../../shared/relay';
import { hash, object, readBoundedFile } from '../../files';
import { kimiHome } from '../../paths';
import { readRelayMetadata } from '../../relay-metadata';
import { jobDirectory } from '../workspace-paths';

const providerName = 'managed:kimi-code';
const defaultEndpoint = 'https://api.kimi.com/coding/v1';
const globalEndpoint = 'https://api.kimi.ai/coding/v1';
const defaultAuthHost = 'https://auth.kimi.com';
const globalAuthHost = 'https://auth.kimi.ai';
const globalKey = 'oauth/kimi-code-env-' + hash(JSON.stringify({
  oauthHost: globalAuthHost, baseUrl: globalEndpoint,
})).slice(0, 16);
const maxConfigBytes = 256 * 1024;
const maxCredentialBytes = 64 * 1024;
const modelCapabilities = new Set(['thinking', 'always_thinking', 'image_in', 'video_in', 'audio_in', 'tool_use']);

/** Project only the fields needed to run one model without taking ownership of Kimi's OAuth login. */
export class KimiAccountCredentials {
  constructor(private readonly home = kimiHome, private readonly now = Date.now) {}

  async modelEnvironment(requestedModel?: string): Promise<NodeJS.ProcessEnv | undefined> {
    try {
      const home = await realpath(this.home());
      const source = await readConfig(join(home, 'config.toml'));
      const provider = object(object(source?.providers)?.[providerName]);
      const oauth = object(provider?.oauth);
      if (provider?.type !== 'kimi' || oauth?.storage !== 'file') return;
      const { base_url: endpoint } = provider;
      const { key, oauth_host: authHost } = oauth;
      const filename = credentialFilename(endpoint, key, authHost);
      if (!filename || typeof endpoint !== 'string') return;
      const model = findModel(source, requestedModel);
      if (!model) return;

      const credentials = await jobDirectory(home, ['credentials'], false);
      const { bytes } = await readRelayMetadata(() => readBoundedFile(join(credentials, filename), {
        maxBytes: maxCredentialBytes, whole: true, stable: true,
        validate: info => {
          if (info.nlink !== 1) throw new Error('Expected an unshared credential file.');
        },
      }));
      const token = object(JSON.parse(bytes.toString('utf8')));
      const { access_token: access, expires_at: expiry, token_type: kind, revoked_reason_code: revoked } = token ?? {};
      if (typeof access !== 'string' || !/^[\x21-\x7e]{1,16384}$/.test(access) ||
          typeof kind !== 'string' || kind.toLowerCase() !== 'bearer' || revoked ||
          typeof expiry !== 'number' || !Number.isSafeInteger(expiry) || expiry * 1000 <= this.now()) return;

      return {
        KIMI_MODEL_NAME: model.model,
        KIMI_MODEL_API_KEY: access,
        KIMI_MODEL_PROVIDER_TYPE: 'kimi',
        KIMI_MODEL_BASE_URL: endpoint,
        KIMI_MODEL_MAX_CONTEXT_SIZE: String(model.max_context_size),
        KIMI_MODEL_CAPABILITIES: Array.isArray(model.capabilities) ?
          model.capabilities.filter(value => typeof value === 'string' && modelCapabilities.has(value)).join(',') : undefined,
      };
    } catch {
      // Discovery is optional. Do not expose paths, parse errors, or credential contents.
      return;
    }
  }
}

async function readConfig(path: string) {
  const { bytes } = await readRelayMetadata(() => readBoundedFile(path, { maxBytes: maxConfigBytes, whole: true, stable: true }));
  const { parse } = require('../../vendor/smol-toml') as { parse: (text: string) => unknown };
  return object(parse(bytes.toString('utf8').replace(/^\uFEFF/, '')));
}

function credentialFilename(endpoint: unknown, key: unknown, authHost: unknown): string | undefined {
  if (endpoint === defaultEndpoint && key === 'oauth/kimi-code' && (authHost === undefined || authHost === defaultAuthHost)) {
    return 'kimi-code.json';
  }
  if (endpoint === globalEndpoint && key === globalKey && authHost === globalAuthHost) {
    return `${globalKey.slice('oauth/'.length)}.json`;
  }
}

function findModel(config: Record<string, unknown> | undefined, requested?: string) {
  const models = object(config?.models);
  const alias = requested || config?.default_model;
  if (!models || typeof alias !== 'string' || !relayModelPattern.test(alias)) return;
  const entry = Object.hasOwn(models, alias) ? models[alias] :
    requested && Object.values(models).find(value => object(value)?.model === requested && object(value)?.provider === providerName);
  const model = object(entry);
  const context = model?.max_context_size;
  if (model?.provider !== providerName || typeof model.model !== 'string' || !relayModelPattern.test(model.model) ||
      (model.protocol !== undefined && model.protocol !== 'kimi') ||
      typeof context !== 'number' || !Number.isSafeInteger(context) || context <= 0) return;
  return { model: model.model, max_context_size: context, capabilities: model.capabilities };
}
