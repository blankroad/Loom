// Agent names. An agent declares its name with LOOM_AGENT; the CLI sends it as the X-Loom-Agent
// header over the agent socket, whose file permissions are the only credential (src/agent-socket.mjs).
// A request without a name is refused. 'agent' and 'human' are reserved and can never be declared,
// so no agent can speak as the user. LEGACY_AGENT is the unnamed agent of older Looms, which the
// ownership rules (src/ownership.mjs) still refuse to share or force for.

export const AGENT_ID = /^[a-z][a-z0-9_-]{0,31}$/;
export const LEGACY_AGENT = 'agent';
export const RESERVED_AGENT_IDS = Object.freeze(['agent', 'human']);
export const AGENT_ID_RULE = 'Agent names are 1 to 32 characters of a-z, 0-9, "_" and "-", starting with a letter; '
  + '"agent" and "human" are reserved';

export function validAgentId(agentId) {
  return typeof agentId === 'string' && AGENT_ID.test(agentId) && !RESERVED_AGENT_IDS.includes(agentId);
}
