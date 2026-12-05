export const relayLaunchTokenEnv = 'AGENTDECK_RELAY_LAUNCH_TOKEN';

export function sanitizedChildEnv(parent = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(parent).filter(([key]) =>
    !/^(?:NODE_OPTIONS|ELECTRON_RUN_AS_NODE)$/i.test(key) && key.toUpperCase() !== relayLaunchTokenEnv));
}

export function runtimeChildEnv(home: string, parent = process.env): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(sanitizedChildEnv(parent)).filter(([key]) => key.toUpperCase() !== 'AGENTDECK_HOME'));
  return { ...env, AGENTDECK_HOME: home };
}
