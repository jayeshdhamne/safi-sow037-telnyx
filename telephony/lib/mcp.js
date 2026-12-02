'use strict';
/**
 * MCP adapter (SOW §5.4), Streamable HTTP at POST /mcp (stateless).
 *
 * Who you are decides which tools exist:
 *   Authorization: Bearer <owner session token>  -> Owner operations
 *   Authorization: Bearer <VOICE_TOOL_SECRET>     -> Voice operations only
 *   anything else                                 -> 401, nothing runs
 * Every Owner tool re-checks that the instance belongs to that Owner.
 */
const crypto = require('crypto');
const { z } = require('zod');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const auth = require('./auth');

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function asResult(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
}

function wrap(fn) {
  return async (args) => {
    try {
      return asResult(await fn(args || {}));
    } catch (e) {
      return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: e.code || 'ERROR', message: e.message }) }] };
    }
  };
}

function buildServer(principal, office) {
  const server = new McpServer({ name: 'safi-office', version: '1.0.0' });
  const inst = { instance_guid: z.string().uuid() };

  if (principal.kind === 'owner') {
    const o = principal.owner.owner_guid;
    server.registerTool('get_status', { description: 'Live status, onboarding and active configuration', inputSchema: inst }, wrap((a) => office.getStatus(o, a.instance_guid)));
    server.registerTool('advance_onboarding', {
      description: 'Run the next onboarding step. Send the onboarding revision you last saw.',
      inputSchema: { ...inst, expected_revision: z.number().int(), acknowledge_fees_and_consent: z.boolean().optional() },
    }, wrap((a) => office.advanceOnboarding(o, a.instance_guid, { expectedRevision: a.expected_revision, acknowledge: a.acknowledge_fees_and_consent })));
    server.registerTool('create_instance', {
      description: 'Register a new Agent Instance from the registered Template (normally done by scripts/bootstrap.js).',
      inputSchema: { office_guid: z.string().uuid(), template_guid: z.string().uuid(), assistant_id: z.string(), texml_app_id: z.string(), phone_number: z.string() },
    }, wrap((a) => office.createInstanceFor ? office.createInstanceFor(o, a) : Promise.reject(Object.assign(new Error('not enabled'), { code: 'NOT_ENABLED' }))));
    server.registerTool('propose_revision', {
      description: 'Propose a configuration change; it is verified automatically',
      inputSchema: { ...inst, change: z.record(z.string(), z.any()) },
    }, wrap((a) => office.proposeRevision(o, a.instance_guid, a.change)));
    server.registerTool('verify', { description: 'Re-run verification of a candidate revision', inputSchema: { ...inst, revision: z.number().int() } }, wrap((a) => office.verifyRevision(o, a.instance_guid, a.revision)));
    server.registerTool('activate', { description: 'Put a VERIFIED revision live', inputSchema: { ...inst, revision: z.number().int() } }, wrap((a) => office.activateRevision(o, a.instance_guid, a.revision)));
    server.registerTool('request_outbound', {
      description: 'Create an outbound call approval request (consent must exist). Dialling needs the Owner to approve it in the Owner UI.',
      inputSchema: { ...inst, to: z.string(), purpose: z.string() },
    }, wrap((a) => office.requestOutbound(o, a.instance_guid, { to: a.to, purpose: a.purpose })));
    server.registerTool('get_call_history', { description: 'Minimized call, booking and event history', inputSchema: { ...inst, limit: z.number().int().max(100).optional() } }, wrap((a) => office.callHistory(o, a.instance_guid, a.limit || 50)));
    server.registerTool('suspend', { description: 'Suspend the receptionist (calls stop reaching the AI)', inputSchema: { ...inst, reason: z.string().optional() } }, wrap((a) => office.suspend(o, a.instance_guid, a.reason)));
  }

  if (principal.kind === 'voice') {
    server.registerTool('get_business_info', { description: 'Approved business facts and FAQs', inputSchema: {} }, wrap(() => office.businessInfo()));
    server.registerTool('get_available_slots', { description: 'Free appointment times', inputSchema: { date: z.string().optional() } }, wrap((a) => office.availableSlots(a)));
    server.registerTool('create_booking', {
      description: 'Book a confirmed slot (only after the caller says yes)',
      inputSchema: { name: z.string(), phone: z.string().optional(), start: z.string() },
    }, wrap((a) => office.createBooking(a)));
  }
  return server;
}

function handler({ settings, office }) {
  return async (req, res) => {
    const token = auth.bearer(req);
    let principal = null;
    if (token && safeEqual(token, settings.toolSecret)) principal = { kind: 'voice' };
    else if (token) {
      const owner = await auth.resolve(settings.sessionSecret, token).catch(() => null);
      if (owner) principal = { kind: 'owner', owner };
    }
    if (!principal) {
      return res.status(401).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized' }, id: null });
    }
    const server = buildServer(principal, office);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  };
}

module.exports = { handler, buildServer };
