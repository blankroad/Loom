// Agent-scoped bearer tokens derived from the configured agent (root) token.
//
// A trusted broker that holds the root token issues one token per agent ID:
//
//   <agentId>/<mac>    mac = base64url(HMAC-SHA256(root, "loom-agent-token/v1\0" + agentId))
//
// The server recomputes the MAC from the ID in the presented token and compares in
// constant time, so it stores nothing per agent. A scoped token reveals only its own
// MAC; without the root it cannot be turned into a token for any other ID. The root
// token itself stays the legacy principal 'agent'. The IDs 'agent' and 'human' are
// reserved and never issued.

import { createHmac, timingSafeEqual } from 'node:crypto';

export const AGENT_ID = /^[a-z][a-z0-9_-]{0,31}$/;
export const LEGACY_AGENT = 'agent';
export const RESERVED_AGENT_IDS = Object.freeze(['agent', 'human']);
const NAMESPACE = 'loom-agent-token/v1\0';
const SCOPED = /^([a-z][a-z0-9_-]{0,31})\/([A-Za-z0-9_-]{43})$/;

export function validAgentId(agentId) {
  return typeof agentId === 'string' && AGENT_ID.test(agentId) && !RESERVED_AGENT_IDS.includes(agentId);
}

function mac(rootToken, agentId) {
  return createHmac('sha256', rootToken).update(NAMESPACE + agentId).digest('base64url');
}

export function issueAgentToken(rootToken, agentId) {
  if (typeof rootToken !== 'string' || rootToken.length < 16) throw new Error('The root agent token is required to issue agent tokens');
  if (!validAgentId(agentId)) {
    throw new Error('Agent IDs are 1 to 32 characters of a-z, 0-9, "_" and "-", starting with a letter; "agent" and "human" are reserved');
  }
  return agentId + '/' + mac(rootToken, agentId);
}

// The agent ID a token claims, without verifying it. For display only.
export function claimedAgentId(token) {
  return SCOPED.exec(token ?? '')?.[1] ?? null;
}

function same(given, expected) {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Resolve a bearer token to its principal: 'human', the legacy 'agent', a scoped agent
// ID, or null. Every comparison is constant time for equal lengths.
export function authenticate(token, { human, agent }) {
  if (typeof token !== 'string' || !token) return null;
  if (same(token, human)) return 'human';
  if (same(token, agent)) return LEGACY_AGENT;
  const scoped = SCOPED.exec(token);
  if (!scoped || !validAgentId(scoped[1])) return null;
  return same(token, scoped[1] + '/' + mac(agent, scoped[1])) ? scoped[1] : null;
}
