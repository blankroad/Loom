// Read-time "Decode As" rules. Port of loom-eth-decode/src/decode_as.rs.
// OWNER: eth-auto worker. FROZEN EXPORTS as below.
//
// Decode a non-standard port as DoIP or SOME/IP, like Wireshark's Decode As. Rules are an
// interpretation of stored bytes chosen by the reader (UI/CLI/agent) per request — never written into
// captured records. Every packet decoded through a rule carries a `decode_as` warning (net layer).

/** Rules per request. */
export const MAX_DECODE_AS_RULES = 8;
export const Transport = Object.freeze({ Tcp: 'tcp', Udp: 'udp' });
export const AppProto = Object.freeze({ Doip: 'doip', SomeIp: 'someip' });

const TRANSPORTS = new Set(Object.values(Transport));
const PROTOS = new Set(Object.values(AppProto));
const RULE_TEXT = /^(tcp|udp):(\d{1,5})=(doip|someip)$/i;

/** Refused rule set; `kind` is 'too_many' | 'bad_port' | 'conflict'; message matches the Rust Display text. */
export class DecodeAsError extends Error {
  constructor(kind, message, details = {}) { super(message); this.name = 'DecodeAsError'; this.kind = kind; Object.assign(this, details); }
}

const badPort = () => new DecodeAsError('bad_port', 'decode_as port must be 1..65535');
const tooMany = max => new DecodeAsError('too_many', `decode_as allows at most ${max} rules`, { max });
const conflict = (transport, port) =>
  new DecodeAsError('conflict', `decode_as maps ${transport} port ${port} to two protocols`, { transport, port });

/** Checks the shape of one rule object (what Rust's types guarantee); returns a frozen copy. */
function ruleOf(r) {
  if (r === null || typeof r !== 'object') throw new TypeError('decode_as rule must be { transport, port, proto }');
  const { transport, port, proto } = r;
  if (!TRANSPORTS.has(transport)) throw new TypeError(`decode_as transport must be tcp or udp, got ${String(transport)}`);
  if (!PROTOS.has(proto)) throw new TypeError(`decode_as protocol must be doip or someip, got ${String(proto)}`);
  if (typeof port !== 'number' || !Number.isInteger(port)) throw new TypeError(`decode_as port must be an integer, got ${String(port)}`);
  // Port 0 and ports past u16 (unrepresentable in Rust) are both refused as BadPort.
  if (port < 1 || port > 0xffff) throw badPort();
  return Object.freeze({ transport, port, proto });
}

const sameRule = (a, b) => a.transport === b.transport && a.port === b.port && a.proto === b.proto;

/** Validated rule set (≤ MAX_DECODE_AS_RULES, no port 0, no conflicting rules). Rule = { transport, port, proto }. Empty = defaults. */
export class DecodeAs {
  #rules = Object.freeze([]);

  /** Validates and deduplicates like Rust DecodeAs::new; throws DecodeAsError. */
  static create(rules = []) {
    const accepted = [];
    for (const raw of rules) {
      const r = ruleOf(raw);
      if (accepted.some(a => sameRule(a, r))) continue;
      if (accepted.some(a => a.transport === r.transport && a.port === r.port)) throw conflict(r.transport, r.port);
      accepted.push(r);
    }
    if (accepted.length > MAX_DECODE_AS_RULES) throw tooMany(MAX_DECODE_AS_RULES);
    const out = new DecodeAs();
    out.#rules = Object.freeze(accepted);
    return out;
  }

  /**
   * Parses CLI text 'udp:64681=doip' (repeatable list) into rules, then create(). Throws DecodeAsError or TypeError.
   * Not in Rust. Accepts one string or an iterable of strings; case-insensitive; surrounding blanks ignored.
   */
  static parse(texts) {
    const list = typeof texts === 'string' ? [texts] : texts;
    if (list === null || list === undefined || typeof list[Symbol.iterator] !== 'function') {
      throw new TypeError('decode_as rules must be a list of "tcp|udp:PORT=doip|someip" strings');
    }
    const rules = [];
    for (const text of list) {
      const m = typeof text === 'string' ? RULE_TEXT.exec(text.trim()) : null;
      if (!m) throw new TypeError(`invalid decode_as rule ${JSON.stringify(String(text))}: expected tcp|udp:PORT=doip|someip`);
      rules.push({ transport: m[1].toLowerCase(), port: Number(m[2]), proto: m[3].toLowerCase() });
    }
    return DecodeAs.create(rules);
  }

  /** The rules, in input order (duplicates removed). */
  rules() { return this.#rules; }

  /** No rule. */
  isEmpty() { return this.#rules.length === 0; }

  /**
   * Rule matching (transport, srcPort or dstPort) in Rust lookup order, or null: the destination
   * port's rule first, else the source port's.
   */
  lookup(transport, srcPort, dstPort) {
    return this.#rules.find(r => r.transport === transport && r.port === dstPort)
      ?? this.#rules.find(r => r.transport === transport && r.port === srcPort)
      ?? null;
  }
}
