export function runtimeChildEnv(home: string, parent = process.env): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(parent).filter(([key]) =>
    !/^(?:AGENTDECK_HOME|NODE_OPTIONS|ELECTRON_RUN_AS_NODE)$/i.test(key)));
  return { ...env, AGENTDECK_HOME: home };
}
